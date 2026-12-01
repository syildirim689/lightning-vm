package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"github.com/vmware/govmomi/object"
	"github.com/vmware/govmomi/property"
	"github.com/vmware/govmomi/simulator"
	"github.com/vmware/govmomi/vim25/mo"
	"github.com/vmware/govmomi/vim25/types"
)

// Against govmomi's simulator (standalone ESXi model): the steps and the refusals, not the behaviour of a real host.

const (
	esxServer = "lvm-11111111-1111-4111-8111-111111111111"
	esxImage  = "lvm-img-22222222-2222-4222-8222-222222222222"
)

func setupESX(t *testing.T) simEnv {
	host, port, srv := startSim(t, simulator.ESX())
	r := Request{Host: host, Port: port, Username: "user", Password: "pass", TLS: TLSSettings{Mode: "pinned", SHA256: fingerprint(srv.Certificate().Raw)}}
	ctx := context.Background()
	c, sm, err := connect(ctx, testGuard(), r)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sm.Logout(context.Background()) })
	vms, _ := retrieve[mo.VirtualMachine](ctx, c, "VirtualMachine", []string{"name", "resourcePool", "datastore", "network"})
	v := vms[0]
	vm := object.NewVirtualMachine(c, v.Self)
	if task, err := vm.PowerOff(ctx); err == nil {
		_ = task.Wait(ctx)
	}
	return simEnv{req: r, c: c, template: v.Self.Value, pool: v.ResourcePool.Value, store: v.Datastore[0].Value, network: v.Network[0].Value}
}

func (e simEnv) clone(copied bool) CloneRequest {
	return CloneRequest{Request: e.req, Name: esxServer, Template: e.template, Pool: e.pool, Datastore: e.store, Network: e.network,
		VCPU: 2, MemoryMB: 2048, DiskGB: 40, Metadata: "{}", Userdata: "#cloud-config\n{}", ServerID: strings.TrimPrefix(esxServer, "lvm-"), Customization: "guestinfo", Copied: copied}
}

func rename(t *testing.T, e simEnv, name string) {
	task, err := object.NewVirtualMachine(e.c, types.ManagedObjectReference{Type: "VirtualMachine", Value: e.template}).Rename(context.Background(), name)
	if err == nil {
		err = task.Wait(context.Background())
	}
	if err != nil {
		t.Fatal(err)
	}
}

func TestHostClone(t *testing.T) {
	e := setupESX(t)
	ctx := context.Background()
	code := func(r CloneRequest) string {
		_, err := cloneVM(ctx, testGuard(), r)
		if err == nil {
			return ""
		}
		return classify(err).Code
	}
	// Any VM that is not an image of the panel's own: its disk is never read.
	if got := code(e.clone(false)); got != "TEMPLATE_NOT_FOUND" {
		t.Fatalf("a foreign VM as the source: %q", got)
	}
	rename(t, e, esxImage)
	bad := e.clone(false)
	bad.Customization = "cloudinit"
	if got := code(bad); got != "PROVISIONING_NOT_SUPPORTED" {
		t.Fatalf("native customization: %q", got)
	}
	bad = e.clone(false)
	bad.Name = "lvm-../x"
	if got := code(bad); got != "INVALID_REQUEST" {
		t.Fatalf("a path as the name: %q", got)
	}

	out, err := cloneVM(ctx, testGuard(), e.clone(false))
	if err != nil {
		t.Fatal(err)
	}
	if out["step"] != "copy" || out["vm"] != nil {
		t.Fatalf("the first call copies the disk: %v", out)
	}
	if s := waitTask(t, e, out["task"].(string)); s.State != "success" {
		t.Fatalf("copy: %+v", s)
	}
	out, err = cloneVM(ctx, testGuard(), e.clone(true))
	if err != nil {
		t.Fatal(err)
	}
	moref := out["vm"].(string)
	if moref == e.template {
		t.Fatal("the new VM is the image")
	}
	ref := types.ManagedObjectReference{Type: "VirtualMachine", Value: moref}
	var v mo.VirtualMachine
	if err := object.NewVirtualMachine(e.c, ref).Properties(ctx, ref, []string{"name", "config"}, &v); err != nil {
		t.Fatal(err)
	}
	if v.Name != esxServer || v.Config.Hardware.NumCPU != 2 || v.Config.Hardware.MemoryMB != 2048 {
		t.Fatalf("shape: %s %+v", v.Name, v.Config.Hardware)
	}
	extra := map[string]string{}
	for _, o := range v.Config.ExtraConfig {
		kv := o.GetOptionValue()
		extra[kv.Key], _ = kv.Value.(string)
	}
	if extra["lightning.server-id"] != strings.TrimPrefix(esxServer, "lvm-") || extra["guestinfo.userdata.encoding"] != "base64" {
		t.Fatalf("extraConfig: %v", extra)
	}
	devices := object.VirtualDeviceList(v.Config.Hardware.Device)
	disk := devices.SelectByType((*types.VirtualDisk)(nil))[0].(*types.VirtualDisk)
	file := disk.Backing.(*types.VirtualDiskFlatVer2BackingInfo).FileName
	if disk.CapacityInKB != 40*1024*1024 || !strings.HasSuffix(file, esxServer+"/"+esxServer+".vmdk") {
		t.Fatalf("disk: %d %s", disk.CapacityInKB, file)
	}
	if len(devices.SelectByType((*types.VirtualEthernetCard)(nil))) != 1 {
		t.Fatal("one network card")
	}
	// A retry finds the VM; one that belongs to another server is not handed out.
	out, err = cloneVM(ctx, testGuard(), e.clone(false))
	if err != nil || out["vm"] != moref || out["existed"] != true {
		t.Fatalf("retry: %v %v", out, err)
	}
	other := e.clone(false)
	other.ServerID = "someone-else"
	if got := code(other); got != "NOT_MANAGED" {
		t.Fatalf("another server's VM: %q", got)
	}
	// While the VM is there, its folder is not touched.
	if _, err := cleanupVM(ctx, e.c, CleanupRequest{Name: esxServer, Datastores: []string{e.store}}); classify(err).Code != "INVALID_STATE" {
		t.Fatalf("cleanup under a VM: %v", err)
	}
}

func TestHostCleanup(t *testing.T) {
	e := setupESX(t)
	ctx := context.Background()
	for _, name := range []string{"", "lvm-", "lnac-vm", esxImage, "../" + esxServer, esxServer + "/.."} {
		if _, err := cleanupVM(ctx, e.c, CleanupRequest{Name: name, Datastores: []string{e.store}}); err == nil || classify(err).Code != "INVALID_REQUEST" {
			t.Fatalf("%q must be refused: %v", name, err)
		}
	}
	rename(t, e, esxImage)
	out, err := cloneVM(ctx, testGuard(), e.clone(false))
	if err != nil {
		t.Fatal(err)
	}
	waitTask(t, e, out["task"].(string))
	for i := 0; i < 2; i++ { // the second finds nothing left
		if _, err := cleanupVM(ctx, e.c, CleanupRequest{Name: esxServer, Datastores: []string{e.store, "datastore-gone"}}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestImportOVARefusals(t *testing.T) {
	e := setupESX(t)
	ctx := context.Background()
	sum := strings.Repeat("0", 64)
	ova := func(name, text string) *bytes.Buffer {
		var b bytes.Buffer
		w := tar.NewWriter(&b)
		_ = w.WriteHeader(&tar.Header{Name: name, Size: int64(len(text)), Mode: 0o600})
		_, _ = w.Write([]byte(text))
		_ = w.Close()
		return &b
	}
	up := ImageUpload{Request: e.req, Name: esxImage, Pool: e.pool, Datastore: e.store, Network: e.network, SHA256: sum}
	bad := up
	bad.Name = esxServer
	for what, c := range map[string]struct {
		r    ImageUpload
		body *bytes.Buffer
		code string
	}{
		"a server's name": {bad, ova("a.ovf", "x"), "INVALID_REQUEST"},
		"no tar":          {up, bytes.NewBufferString("not an ova"), "IMAGE_INVALID"},
		"no descriptor":   {up, ova("disk.vmdk", "x"), "IMAGE_INVALID"},
		"a bad one":       {up, ova("a.ovf", "<nothing"), "IMAGE_INVALID"},
	} {
		if _, err := importOVA(ctx, e.c, c.r, c.body); err == nil || classify(err).Code != c.code {
			t.Fatalf("%s: %v", what, err)
		}
	}
}

const esxOVF = `<?xml version="1.0" encoding="UTF-8"?>
<Envelope xmlns="http://schemas.dmtf.org/ovf/envelope/1" xmlns:ovf="http://schemas.dmtf.org/ovf/envelope/1" xmlns:rasd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_ResourceAllocationSettingData" xmlns:vssd="http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/CIM_VirtualSystemSettingData">
  <References><File ovf:href="disk.vmdk" ovf:id="file1" ovf:size="4"/></References>
  <DiskSection><Info>d</Info><Disk ovf:capacity="10" ovf:capacityAllocationUnits="byte * 2^30" ovf:diskId="vmdisk1" ovf:fileRef="file1"/></DiskSection>
  <NetworkSection><Info>n</Info><Network ovf:name="VM Network"><Description>n</Description></Network></NetworkSection>
  <VirtualSystem ovf:id="vm"><Info>v</Info><Name>vm</Name><OperatingSystemSection ovf:id="94"><Info>o</Info></OperatingSystemSection>
    <VirtualHardwareSection><Info>h</Info><System><vssd:ElementName>v</vssd:ElementName><vssd:InstanceID>0</vssd:InstanceID><vssd:VirtualSystemType>vmx-13</vssd:VirtualSystemType></System>
      <Item><rasd:InstanceID>1</rasd:InstanceID><rasd:ResourceType>3</rasd:ResourceType><rasd:VirtualQuantity>1</rasd:VirtualQuantity></Item>
      <Item><rasd:InstanceID>2</rasd:InstanceID><rasd:ResourceType>4</rasd:ResourceType><rasd:VirtualQuantity>512</rasd:VirtualQuantity></Item>
      <Item><rasd:InstanceID>3</rasd:InstanceID><rasd:ResourceType>6</rasd:ResourceType><rasd:ResourceSubType>VirtualSCSI</rasd:ResourceSubType><rasd:Address>0</rasd:Address></Item>
      <Item><rasd:InstanceID>4</rasd:InstanceID><rasd:ResourceType>17</rasd:ResourceType><rasd:Parent>3</rasd:Parent><rasd:AddressOnParent>0</rasd:AddressOnParent><rasd:HostResource>ovf:/disk/vmdisk1</rasd:HostResource></Item>
      <Item><rasd:InstanceID>5</rasd:InstanceID><rasd:ResourceType>10</rasd:ResourceType><rasd:ResourceSubType>VmxNet3</rasd:ResourceSubType><rasd:Connection>VM Network</rasd:Connection></Item>
    </VirtualHardwareSection></VirtualSystem>
</Envelope>`

func TestImportOVA(t *testing.T) {
	e := setupESX(t)
	ctx := context.Background()
	var b bytes.Buffer
	w := tar.NewWriter(&b)
	for _, f := range [][2]string{{"a.ovf", esxOVF}, {"a.mf", "x"}, {"disk.vmdk", "disk"}} {
		_ = w.WriteHeader(&tar.Header{Name: f[0], Size: int64(len(f[1])), Mode: 0o600})
		_, _ = w.Write([]byte(f[1]))
	}
	_ = w.Close()
	sum := sha256.Sum256(b.Bytes())
	up := ImageUpload{Request: e.req, Name: esxImage, Pool: e.pool, Datastore: e.store, Network: e.network, SHA256: strings.Repeat("0", 64)}
	// Not the file the publisher lists: refused.
	if _, err := importOVA(ctx, e.c, up, bytes.NewReader(b.Bytes())); err == nil || classify(err).Code != "IMAGE_CHECKSUM_MISMATCH" {
		t.Fatalf("checksum: %v", err)
	}
	// Cut off before its disk: refused, whatever its checksum.
	up.SHA256 = hex.EncodeToString(sum[:])
	if _, err := importOVA(ctx, e.c, up, bytes.NewReader(b.Bytes()[:len(esxOVF)+512])); err == nil {
		t.Fatal("a cut-off OVA was accepted")
	}
	out, err := importOVA(ctx, e.c, up, bytes.NewReader(b.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	vm, err := findVM(ctx, e.c, esxImage)
	if err != nil || vm == nil || out.(map[string]any)["template"] != vm.MoRef {
		t.Fatalf("imported: %v %v %v", out, vm, err)
	}
}

// A standalone ESXi fails a running task with NoPermission when the session that started it logs out.
func TestHostTaskKeepsItsSession(t *testing.T) {
	simulator.TaskDelay.MethodDelay = map[string]int{"CopyVirtualDisk": 1500}
	defer func() { simulator.TaskDelay.MethodDelay = nil }()
	e := setupESX(t)
	ctx := context.Background()
	rename(t, e, esxImage)
	sessions := func() int {
		var m mo.SessionManager
		if err := property.DefaultCollector(e.c).RetrieveOne(ctx, *e.c.ServiceContent.SessionManager, []string{"sessionList"}, &m); err != nil {
			t.Fatal(err)
		}
		return len(m.SessionList)
	}
	before := sessions()
	out, err := cloneVM(ctx, testGuard(), e.clone(false))
	if err != nil {
		t.Fatal(err)
	}
	if s, _ := taskState(ctx, e.c, out["task"].(string)); s == nil || s.State == "success" {
		t.Fatalf("the copy should still run: %+v", s)
	}
	if got := sessions(); got != before+1 {
		t.Fatalf("the session of a running copy: %d before, %d now", before, got)
	}
	waitTask(t, e, out["task"].(string))
	for i := 0; sessions() != before; i++ {
		if i > 100 {
			t.Fatalf("the session was not ended after its task: %d before, %d now", before, sessions())
		}
		time.Sleep(50 * time.Millisecond)
	}
}
