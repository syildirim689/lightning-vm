package main

import (
	"archive/tar"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/vmware/govmomi/fault"
	"github.com/vmware/govmomi/nfc"
	"github.com/vmware/govmomi/object"
	"github.com/vmware/govmomi/ovf"
	"github.com/vmware/govmomi/vim25"
	"github.com/vmware/govmomi/vim25/mo"
	"github.com/vmware/govmomi/vim25/soap"
	"github.com/vmware/govmomi/vim25/types"
)

// Creating servers on a standalone ESXi. It has no CloneVM_Task and no templates, so an image is a powered-off VM the
// panel imported itself ("lvm-img-<image id>", from an OVA), and a server is a copy of that VM's disk in a folder of its
// own ("[datastore] lvm-<server id>/") with a new VM around it. The guest is set up through guestinfo (cloud-init).

var (
	serverName = regexp.MustCompile(`^lvm-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	imageName  = regexp.MustCompile(`^lvm-img-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	sha256Hex  = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// hostClone makes the server in two calls. The first copies the disk and answers with the task and step "copy"; once
// that task succeeded, the caller asks again with copied, and gets the VM. A caller that does not know how the copy
// ended asks without copied: the disk is then copied anew, over what is there. (A copy still running holds a lock on its
// file, so the second one fails and is tried again later.) The caller keeps to one datastore between the two.
func hostClone(ctx context.Context, c *vim25.Client, r CloneRequest) (map[string]any, error) {
	if !serverName.MatchString(r.Name) {
		return nil, &Failure{Code: "INVALID_REQUEST", Message: "a managed server name is required"}
	}
	if r.Customization != "guestinfo" || r.Reserve {
		return nil, &Failure{Code: "PROVISIONING_NOT_SUPPORTED", Message: "a standalone ESXi sets guests up through guestinfo and reserves nothing"}
	}
	existing, err := findVM(ctx, c, r.Name)
	if err != nil {
		return nil, classify(err)
	}
	if existing != nil { // a retry: the VM may have been made right before its disk was grown
		if existing.ServerID != r.ServerID {
			return nil, &Failure{Code: "NOT_MANAGED", Message: "a VM with this name belongs to something else"}
		}
		if existing.PowerState == string(types.VirtualMachinePowerStatePoweredOff) {
			if err := growDisk(ctx, c, existing.MoRef, r.DiskGB); err != nil {
				return nil, classify(err)
			}
		}
		return map[string]any{"vm": existing.MoRef, "existed": true}, nil
	}

	srcRef := types.ManagedObjectReference{Type: "VirtualMachine", Value: r.Template}
	var src mo.VirtualMachine
	if err := object.NewVirtualMachine(c, srcRef).Properties(ctx, srcRef, []string{"name", "config", "runtime.powerState", "snapshot"}, &src); err != nil || src.Config == nil {
		return nil, &Failure{Code: "TEMPLATE_NOT_FOUND", Message: "image VM not found"}
	}
	// Only an image of the panel's own: an id can name another VM by now, and no other VM's disk is ever read.
	if !imageName.MatchString(src.Name) {
		return nil, &Failure{Code: "TEMPLATE_NOT_FOUND", Message: "the source is not an image of this platform"}
	}
	if src.Runtime.PowerState != types.VirtualMachinePowerStatePoweredOff || src.Snapshot != nil {
		return nil, &Failure{Code: "INVALID_STATE", Message: "the image VM must be off and without snapshots"}
	}
	devices := object.VirtualDeviceList(src.Config.Hardware.Device)
	disks := devices.SelectByType((*types.VirtualDisk)(nil))
	nics := devices.SelectByType((*types.VirtualEthernetCard)(nil))
	if len(disks) == 0 {
		return nil, &Failure{Code: "VM_HAS_NO_DISK", Message: "the image has no disk"}
	}
	if len(nics) == 0 {
		return nil, &Failure{Code: "TEMPLATE_HAS_NO_NIC", Message: "the image needs a network adapter"}
	}
	disk := disks[0].(*types.VirtualDisk)
	if r.DiskGB*1024*1024 < disk.CapacityInKB {
		return nil, &Failure{Code: "DISK_SMALLER_THAN_TEMPLATE", Message: "requested disk is smaller than the image's disk"}
	}
	backing, ok := disk.Backing.(*types.VirtualDiskFlatVer2BackingInfo)
	if !ok {
		return nil, &Failure{Code: "DISK_NOT_SUPPORTED", Message: "only flat virtual disks can be copied"}
	}
	ds, dc, err := datastoreOf(ctx, c, r.Datastore)
	if err != nil {
		return nil, classify(err)
	}
	target := ds.Path(r.Name + "/" + r.Name + ".vmdk")

	if !r.Copied {
		if err := object.NewFileManager(c).MakeDirectory(ctx, ds.Path(r.Name), dc, false); err != nil && !fault.Is(err, &types.FileAlreadyExists{}) {
			return nil, classify(err)
		}
		task, err := object.NewVirtualDiskManager(c).CopyVirtualDisk(ctx, backing.FileName, dc, target, dc,
			&types.VirtualDiskSpec{DiskType: string(types.VirtualDiskTypeThin), AdapterType: string(types.VirtualDiskAdapterTypeLsiLogic)}, true)
		if err != nil {
			return nil, classify(err)
		}
		return map[string]any{"task": task.Reference().Value, "step": "copy", "existed": false}, nil
	}

	nicBacking, err := networkBacking(ctx, c, r.Network)
	if err != nil {
		return nil, &Failure{Code: "NETWORK_NOT_FOUND", Message: "network not found"}
	}
	list := object.VirtualDeviceList{}
	scsi, err := object.SCSIControllerTypes().CreateSCSIController(scsiType(devices, disk.ControllerKey))
	if err != nil {
		return nil, classify(err)
	}
	ctl := scsi.(types.BaseVirtualSCSIController).GetVirtualSCSIController()
	ctl.Key, ctl.BusNumber = -101, 0
	nic, err := object.EthernetCardTypes().CreateEthernetCard(cardType(nics[0]), nicBacking)
	if err != nil {
		return nil, classify(err)
	}
	nic.(types.BaseVirtualEthernetCard).GetVirtualEthernetCard().Key = -103
	list = append(list, scsi, &types.VirtualDisk{VirtualDevice: types.VirtualDevice{Key: -102, ControllerKey: -101, UnitNumber: types.NewInt32(0),
		Backing: &types.VirtualDiskFlatVer2BackingInfo{VirtualDeviceFileBackingInfo: types.VirtualDeviceFileBackingInfo{FileName: target},
			DiskMode: string(types.VirtualDiskModePersistent), ThinProvisioned: types.NewBool(true)}}}, nic)
	changes, err := list.ConfigSpec(types.VirtualDeviceConfigSpecOperationAdd)
	if err != nil {
		return nil, classify(err)
	}
	for _, ch := range changes {
		ch.GetVirtualDeviceConfigSpec().FileOperation = "" // the disk file is there already
	}
	config, _ := cloneConfig(r, nil)
	config.Name, config.GuestId, config.Firmware = r.Name, src.Config.GuestId, src.Config.Firmware
	config.Files = &types.VirtualMachineFileInfo{VmPathName: ds.Path(r.Name + "/" + r.Name + ".vmx")}
	config.DeviceChange = changes
	if b := src.Config.BootOptions; b != nil && b.EfiSecureBootEnabled != nil {
		config.BootOptions = &types.VirtualMachineBootOptions{EfiSecureBootEnabled: b.EfiSecureBootEnabled}
	}
	folders, err := dc.Folders(ctx)
	if err != nil {
		return nil, classify(err)
	}
	pool := object.NewResourcePool(c, types.ManagedObjectReference{Type: "ResourcePool", Value: r.Pool})
	task, err := folders.VmFolder.CreateVM(ctx, *config, pool, nil)
	if err != nil {
		return nil, classify(err)
	}
	info, err := task.WaitForResult(ctx, nil)
	if err != nil {
		return nil, classify(err)
	}
	ref, ok := info.Result.(types.ManagedObjectReference)
	if !ok {
		return nil, &Failure{Code: "TASK_FAILED", Message: "the host did not name the new VM"}
	}
	if err := growDisk(ctx, c, ref.Value, r.DiskGB); err != nil {
		return nil, classify(err)
	}
	return map[string]any{"vm": ref.Value, "existed": false}, nil
}

// scsiType is the kind of the image's own controller; a disk on another bus gets VMware's paravirtual one.
func scsiType(devices object.VirtualDeviceList, key int32) string {
	if d := devices.FindByKey(key); d != nil {
		if _, ok := d.(types.BaseVirtualSCSIController); ok {
			return devices.Type(d)
		}
	}
	return "pvscsi"
}

// growDisk makes the first disk at least gb large; it never shrinks one.
func growDisk(ctx context.Context, c *vim25.Client, moref string, gb int64) error {
	vm := object.NewVirtualMachine(c, types.ManagedObjectReference{Type: "VirtualMachine", Value: moref})
	devices, err := vm.Device(ctx)
	if err != nil {
		return err
	}
	disks := devices.SelectByType((*types.VirtualDisk)(nil))
	if len(disks) == 0 {
		return &Failure{Code: "VM_HAS_NO_DISK", Message: "the VM has no disk"}
	}
	disk, want := disks[0].(*types.VirtualDisk), gb*1024*1024
	if disk.CapacityInKB >= want {
		return nil
	}
	disk.CapacityInKB, disk.CapacityInBytes = want, want*1024
	task, err := vm.Reconfigure(ctx, types.VirtualMachineConfigSpec{DeviceChange: []types.BaseVirtualDeviceConfigSpec{
		&types.VirtualDeviceConfigSpec{Operation: types.VirtualDeviceConfigSpecOperationEdit, Device: disk}}})
	if err != nil {
		return err
	}
	return task.Wait(ctx)
}

type CleanupRequest struct {
	Request
	Name       string   `json:"name"`
	Datastores []string `json:"datastores"`
}

// cleanupVM removes what a build that never became a VM left behind: the server's own folder. It is refused while any
// registered VM, under whatever name, lives in or has a disk in that folder. A folder that is not there is fine.
func cleanupVM(ctx context.Context, c *vim25.Client, r CleanupRequest) (any, error) {
	if !serverName.MatchString(r.Name) {
		return nil, &Failure{Code: "INVALID_REQUEST", Message: "a managed server name is required"}
	}
	vms, err := retrieve[mo.VirtualMachine](ctx, c, "VirtualMachine", []string{"name", "layoutEx", "config.files", "config.extraConfig"})
	if err != nil {
		return nil, err
	}
	uses := func(file string) bool { return strings.Contains(file, "] "+r.Name+"/") }
	for _, v := range vms {
		if managedName(v.Name, v.Config) == r.Name || (v.Config != nil && uses(v.Config.Files.VmPathName)) {
			return nil, &Failure{Code: "INVALID_STATE", Message: "a VM still uses the folder"}
		}
		if v.LayoutEx != nil {
			for _, f := range v.LayoutEx.File {
				if uses(f.Name) {
					return nil, &Failure{Code: "INVALID_STATE", Message: "a VM still uses the folder"}
				}
			}
		}
	}
	for _, moref := range r.Datastores {
		ds, dc, err := datastoreOf(ctx, c, moref)
		if err != nil {
			if classify(err).Code == "DATASTORE_NOT_FOUND" {
				continue
			}
			return nil, err
		}
		task, err := object.NewFileManager(c).DeleteDatastoreFile(ctx, ds.Path(r.Name), dc)
		if err == nil {
			err = task.Wait(ctx)
		}
		if err != nil && !fault.Is(err, &types.FileNotFound{}) {
			return nil, err
		}
	}
	return map[string]any{}, nil
}

type ImageUpload struct {
	Request
	Name      string `json:"name"` // lvm-img-<image id>
	Pool      string `json:"pool"`
	Datastore string `json:"datastore"`
	Network   string `json:"network"`
	SHA256    string `json:"sha256"` // of the whole OVA; nothing is kept when it differs
}

// importOVA streams an OVA (a tar: the .ovf first, then its disk) into a new powered-off VM. Nothing is stored here: the
// disk goes straight into the host's import lease, and the lease is only completed once the whole file has been read and
// its checksum is the expected one. Otherwise it is aborted, which removes the VM.
func importOVA(ctx context.Context, c *vim25.Client, r ImageUpload, body io.Reader) (any, error) {
	if !imageName.MatchString(r.Name) || !sha256Hex.MatchString(r.SHA256) || r.Pool == "" || r.Datastore == "" || r.Network == "" {
		return nil, &Failure{Code: "INVALID_REQUEST", Message: "name, pool, datastore, network and sha256 are required"}
	}
	bad := func(msg string) error { return &Failure{Code: "IMAGE_INVALID", Message: msg} }
	// What an interrupted attempt left under this name was never offered as an image.
	if _, err := deleteTemplate(ctx, c, ImageRequest{Name: r.Name}); err != nil {
		return nil, err
	}
	_, dc, err := datastoreOf(ctx, c, r.Datastore)
	if err != nil {
		return nil, err
	}
	folders, err := dc.Folders(ctx)
	if err != nil {
		return nil, err
	}
	hash := sha256.New()
	whole := io.TeeReader(body, hash)
	files := tar.NewReader(whole)
	head, err := files.Next()
	if err != nil || path.Ext(head.Name) != ".ovf" || head.Size > 1<<20 {
		return nil, bad("the file is not an OVA")
	}
	descriptor, err := io.ReadAll(files)
	if err != nil {
		return nil, bad("the OVA could not be read")
	}
	envelope, err := ovf.Unmarshal(strings.NewReader(string(descriptor)))
	if err != nil {
		return nil, bad("the OVF descriptor could not be read")
	}
	params := types.OvfCreateImportSpecParams{EntityName: r.Name, DiskProvisioning: string(types.OvfCreateImportSpecParamsDiskProvisioningTypeThin),
		OvfManagerCommonParams: types.OvfManagerCommonParams{Locale: "US"}}
	if envelope.Network != nil {
		for _, n := range envelope.Network.Networks {
			params.NetworkMapping = append(params.NetworkMapping, types.OvfNetworkMapping{Name: n.Name, Network: types.ManagedObjectReference{Type: "Network", Value: r.Network}})
		}
	}
	pool := object.NewResourcePool(c, types.ManagedObjectReference{Type: "ResourcePool", Value: r.Pool})
	spec, err := ovf.NewManager(c).CreateImportSpec(ctx, string(descriptor), pool, types.ManagedObjectReference{Type: "Datastore", Value: r.Datastore}, &params)
	if err != nil {
		return nil, err
	}
	if len(spec.Error) > 0 {
		return nil, bad("the host refuses this OVA: " + spec.Error[0].LocalizedMessage)
	}
	vmSpec, ok := spec.ImportSpec.(*types.VirtualMachineImportSpec)
	if !ok {
		return nil, bad("the OVA does not describe one VM")
	}
	vmSpec.ConfigSpec.Annotation = "Image of Lightning VM: keep it off and unchanged"
	lease, err := pool.ImportVApp(ctx, vmSpec, folders.VmFolder, nil)
	if err != nil {
		return nil, err
	}
	done := false
	defer func() {
		if !done { // also when the caller went away: the half-made VM is removed all the same
			actx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer cancel()
			_ = lease.Abort(actx, nil)
		}
	}()
	info, err := lease.Wait(ctx, spec.FileItem)
	if err != nil {
		return nil, err
	}
	items := map[string]nfc.FileItem{}
	for _, i := range info.Items {
		items[i.Path] = i
	}
	updater := lease.StartUpdater(ctx, info)
	defer updater.Done()
	for {
		h, err := files.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, bad("the OVA ended early")
		}
		item, wanted := items[h.Name]
		if !wanted { // the manifest, or files the VM does not need
			continue
		}
		if err := lease.Upload(ctx, item, files, soap.Upload{ContentLength: h.Size}); err != nil {
			return nil, err
		}
		delete(items, h.Name)
	}
	if len(items) > 0 {
		return nil, bad("the OVA lacks a disk its descriptor names")
	}
	if _, err := io.Copy(io.Discard, whole); err != nil { // the tar's padding belongs to the checksum
		return nil, bad("the OVA ended early")
	}
	if hex.EncodeToString(hash.Sum(nil)) != r.SHA256 {
		return nil, &Failure{Code: "IMAGE_CHECKSUM_MISMATCH", Message: "the file is not the one its publisher lists"}
	}
	if err := lease.Complete(ctx); err != nil {
		return nil, err
	}
	done = true
	var v mo.VirtualMachine
	if err := object.NewVirtualMachine(c, info.Entity).Properties(ctx, info.Entity, []string{"config.hardware.device"}, &v); err != nil {
		return nil, err
	}
	gb := int64(0)
	if devices, err := vmDevices(v); err == nil {
		if disks := devices.SelectByType((*types.VirtualDisk)(nil)); len(disks) > 0 {
			gb = (disks[0].(*types.VirtualDisk).CapacityInKB + 1024*1024 - 1) / (1024 * 1024)
		}
	}
	return map[string]any{"template": info.Entity.Value, "diskGb": gb}, nil
}

// Like the ISO upload: the target arrives base64-encoded in X-Upload, the OVA as the body.
func imageUploadHandler(guard *netGuard) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req ImageUpload
		raw, err := base64.StdEncoding.DecodeString(r.Header.Get("X-Upload"))
		if err != nil || json.Unmarshal(raw, &req) != nil || r.ContentLength <= 0 {
			writeJSON(w, 400, Failure{Code: "INVALID_REQUEST", Message: "X-Upload header and Content-Length are required"})
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 6*time.Hour)
		defer cancel()
		start := time.Now()
		out, err := withClient(ctx, guard, req.Request, func(c *vim25.Client) (any, error) { return importOVA(ctx, c, req, r.Body) })
		if err != nil {
			f := classify(err)
			logger.Warn("image_upload_failed", "code", f.Code, "error", f.Message)
			writeJSON(w, failureStatus(f.Code), f)
			return
		}
		logger.Info("image_uploaded", "bytes", r.ContentLength, "duration_ms", time.Since(start).Milliseconds())
		writeJSON(w, 200, out)
	}
}

// cardType is the kind of the image's own network card, as govmomi names it.
func cardType(d types.BaseVirtualDevice) string {
	switch d.(type) {
	case *types.VirtualE1000:
		return "e1000"
	case *types.VirtualE1000e:
		return "e1000e"
	}
	return "vmxnet3"
}
