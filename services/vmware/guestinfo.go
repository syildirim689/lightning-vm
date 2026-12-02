package main

import (
	"context"
	"encoding/base64"
	"strings"

	"github.com/vmware/govmomi/object"
	"github.com/vmware/govmomi/vim25"
	"github.com/vmware/govmomi/vim25/mo"
	"github.com/vmware/govmomi/vim25/types"
)

// GuestinfoRequest hands a running server's cloud-init new data through guestinfo (cloud-init's VMware datasource).
// The worker sends it with a new instance-id, so the guest applies it on the next boot: the emergency root password.
type GuestinfoRequest struct {
	Request
	VM         string `json:"vm"`
	ExpectName string `json:"expectName"` // "lvm-<server id>"
	Metadata   string `json:"metadata"`
	Userdata   string `json:"userdata"`
}

// setGuestinfo writes the cloud-init metadata and userdata into the server's own VM, and only into it.
func setGuestinfo(ctx context.Context, c *vim25.Client, r GuestinfoRequest) (any, error) {
	if r.Metadata == "" || r.Userdata == "" || len(r.Metadata)+len(r.Userdata) > 60000 || !strings.HasPrefix(r.ExpectName, managedPrefix) || !serverUUID.MatchString(strings.TrimPrefix(r.ExpectName, managedPrefix)) {
		return nil, &Failure{Code: "INVALID_REQUEST", Message: "metadata, userdata and the server's managed name are required"}
	}
	ref := types.ManagedObjectReference{Type: "VirtualMachine", Value: r.VM}
	vm := object.NewVirtualMachine(c, ref)
	var v mo.VirtualMachine
	if err := vm.Properties(ctx, ref, []string{"name", "config.template", "config.extraConfig"}, &v); err != nil {
		return nil, err
	}
	if managedName(v.Name, v.Config) != r.ExpectName {
		return nil, &Failure{Code: "VM_MISMATCH", Message: "this VM is not the server's"}
	}
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	task, err := vm.Reconfigure(ctx, types.VirtualMachineConfigSpec{ExtraConfig: []types.BaseOptionValue{
		&types.OptionValue{Key: "guestinfo.metadata", Value: b64(r.Metadata)}, &types.OptionValue{Key: "guestinfo.metadata.encoding", Value: "base64"},
		&types.OptionValue{Key: "guestinfo.userdata", Value: b64(r.Userdata)}, &types.OptionValue{Key: "guestinfo.userdata.encoding", Value: "base64"},
	}})
	if err != nil {
		return nil, err
	}
	if err := task.Wait(ctx); err != nil {
		return nil, err
	}
	return map[string]any{"set": true}, nil
}
