package main

import (
	"context"
	"encoding/base64"
	"testing"

	"github.com/vmware/govmomi/object"
	"github.com/vmware/govmomi/vim25/mo"
	"github.com/vmware/govmomi/vim25/types"
)

func TestGuestinfo(t *testing.T) {
	e := setupVPX(t)
	ctx := context.Background()
	const id = "2b8e4f10-3c5d-4e6f-8a9b-0c1d2e3f4a5b"
	const name = "lvm-" + id
	out, err := cloneVM(ctx, testGuard(), CloneRequest{Request: e.req, Name: name, Template: e.template, Pool: e.pool, Datastore: e.store,
		Network: e.network, VCPU: 1, MemoryMB: 1024, DiskGB: 10, Metadata: metadata, ServerID: id})
	if err != nil {
		t.Fatal(err)
	}
	vm := waitTask(t, e, out["task"].(string)).VM
	ask := GuestinfoRequest{VM: vm, ExpectName: name, Metadata: `{"instance-id":"x-pw-1"}`, Userdata: "#cloud-config\n{}"}
	for _, bad := range []GuestinfoRequest{{VM: vm, ExpectName: name, Userdata: "u"}, {VM: vm, ExpectName: name, Metadata: "m"}, {VM: vm, ExpectName: id, Metadata: "m", Userdata: "u"},
		{VM: vm, ExpectName: "lvm-00000000-0000-4000-8000-000000000000", Metadata: "m", Userdata: "u"}} {
		if _, err := setGuestinfo(ctx, e.c, bad); err == nil {
			t.Fatalf("accepted: %+v", bad)
		}
	}
	if _, err := setGuestinfo(ctx, e.c, ask); err != nil {
		t.Fatal(err)
	}
	var v mo.VirtualMachine
	ref := types.ManagedObjectReference{Type: "VirtualMachine", Value: vm}
	if err := object.NewVirtualMachine(e.c, ref).Properties(ctx, ref, []string{"config.extraConfig"}, &v); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, o := range v.Config.ExtraConfig {
		kv := o.GetOptionValue()
		s, _ := kv.Value.(string)
		got[kv.Key] = s
	}
	if got["guestinfo.metadata"] != base64.StdEncoding.EncodeToString([]byte(ask.Metadata)) || got["guestinfo.userdata.encoding"] != "base64" {
		t.Fatalf("guestinfo: %v", got)
	}
}
