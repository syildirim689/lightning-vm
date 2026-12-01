package main

import (
	"context"
	"testing"

	"github.com/vmware/govmomi/object"
	"github.com/vmware/govmomi/vim25/types"
)

func TestLabel(t *testing.T) {
	e := setupVPX(t)
	ctx := context.Background()
	const id = "7c1d7a52-64c5-4f0e-9a35-0f6b1f2f7a11"
	const name = "lvm-" + id
	out, err := cloneVM(ctx, testGuard(), CloneRequest{Request: e.req, Name: name, Template: e.template, Pool: e.pool, Datastore: e.store,
		Network: e.network, VCPU: 1, MemoryMB: 1024, DiskGB: 10, Metadata: metadata, ServerID: id})
	if err != nil {
		t.Fatal(err)
	}
	vm := waitTask(t, e, out["task"].(string)).VM
	ask := LabelRequest{VM: vm, ExpectName: name, Label: "acme-istanbul-vm-a1b2c3"}
	for _, bad := range []LabelRequest{{VM: vm, ExpectName: name, Label: "a/b"}, {VM: vm, ExpectName: name, Label: ""}, {VM: vm, ExpectName: name, Label: "LVM-x"}, {VM: vm, ExpectName: "lvm-x", Label: "ok"}, {VM: vm, ExpectName: id, Label: "ok"}} {
		if _, err := labelVM(ctx, e.c, bad); err == nil {
			t.Fatalf("accepted: %+v", bad)
		}
	}
	other := ask
	other.ExpectName = "lvm-00000000-0000-4000-8000-000000000000"
	if _, err := labelVM(ctx, e.c, other); err == nil {
		t.Fatal("another server's VM was labelled")
	}
	for i := 0; i < 2; i++ { // the second time changes nothing
		if _, err := labelVM(ctx, e.c, ask); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := object.NewVirtualMachine(e.c, types.ManagedObjectReference{Type: "VirtualMachine", Value: vm}).ObjectName(ctx)
	if err != nil || raw != ask.Label {
		t.Fatalf("name %q, %v", raw, err)
	}
	// Still the server to everything that asks: found, listed, measured, cloned only once, and renamed again.
	if st, _ := findVM(ctx, e.c, name); st == nil || st.MoRef != vm || st.Name != name {
		t.Fatalf("not found: %+v", st)
	}
	again, err := cloneVM(ctx, testGuard(), CloneRequest{Request: e.req, Name: name, Template: e.template, Pool: e.pool, Datastore: e.store, Network: e.network, VCPU: 1, MemoryMB: 1024, DiskGB: 10, Metadata: metadata, ServerID: id})
	if err != nil || again["vm"] != vm {
		t.Fatalf("a second VM: %v %v", again, err)
	}
	rep, err := powerReport(ctx, e.c)
	if err != nil {
		t.Fatal(err)
	}
	seen := false
	for _, p := range rep.Placed {
		seen = seen || p.Name == name
	}
	if !seen {
		t.Fatalf("not measured: %+v", rep.Placed)
	}
	if _, _, err := managedVM(ctx, e.c, vm); err != nil {
		t.Fatal(err)
	}
	ask.Label = "acme-2"
	if _, err := labelVM(ctx, e.c, ask); err != nil {
		t.Fatal(err)
	}
	// A name another VM has is refused, and so is everything once somebody renamed the VM by hand.
	foreign, err := vmStates(ctx, e.c, func(n string) bool { return n != name })
	if err != nil || len(foreign) == 0 {
		t.Fatal("no other VM", err)
	}
	dup := ask
	dup.Label = foreign[0].Name
	if _, err := labelVM(ctx, e.c, dup); err == nil {
		t.Fatal("a taken name was accepted")
	}
	if _, err := labelVM(ctx, e.c, LabelRequest{VM: foreign[0].MoRef, ExpectName: name, Label: "stolen"}); err == nil {
		t.Fatal("a foreign VM was labelled")
	}
	task, err := object.NewVirtualMachine(e.c, types.ManagedObjectReference{Type: "VirtualMachine", Value: vm}).Rename(ctx, "by-hand")
	if err != nil {
		t.Fatal(err)
	}
	_ = task.Wait(ctx)
	if _, err := destroyVM(ctx, e.c, VMRequest{VM: vm}); err == nil {
		t.Fatal("a VM under an unknown name was destroyed")
	}
	if _, err := destroyVM(ctx, e.c, VMRequest{VM: foreign[0].MoRef}); err == nil {
		t.Fatal("a foreign VM was destroyed")
	}
}
