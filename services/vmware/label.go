package main

import (
	"context"
	"regexp"
	"strings"

	"github.com/vmware/govmomi/object"
	"github.com/vmware/govmomi/vim25"
	"github.com/vmware/govmomi/vim25/mo"
	"github.com/vmware/govmomi/vim25/types"
)

// A server's VM is known by its managed name, "lvm-<server id>". It may be shown under a readable name in vSphere: the
// server id and that name are then kept inside the VM, and it is managed only while its name is the one kept. A copy
// made by hand in vCenter inherits the id but has another name, so it is never taken for the server; a VM nobody
// labelled (it has no id inside) is never managed whatever it is called. Everywhere else in this service, and in every
// answer, the VM goes by its managed name.

const (
	labelID   = "lightning.server-id"
	labelName = "lightning.vm-name"
	labelNext = "lightning.vm-name-next" // while a rename is under way
)

var (
	serverUUID = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	vmLabel    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,78}$`)
)

func managedName(name string, config *types.VirtualMachineConfigInfo) string {
	if strings.HasPrefix(name, managedPrefix) || config == nil || name == "" || config.Template {
		return name
	}
	var id, kept, next string
	for _, o := range config.ExtraConfig {
		kv := o.GetOptionValue()
		s, _ := kv.Value.(string)
		switch kv.Key {
		case labelID:
			id = s
		case labelName:
			kept = s
		case labelNext:
			next = s
		}
	}
	if serverUUID.MatchString(id) && (name == kept || name == next) {
		return managedPrefix + id
	}
	return name
}

type LabelRequest struct {
	Request
	VM         string `json:"vm"`
	ExpectName string `json:"expectName"` // "lvm-<server id>"
	Label      string `json:"label"`
}

// labelVM shows a managed VM under another name. A name any VM has already is refused (a standalone ESXi would take it).
// The name is written into the VM before and after the rename, so that it is known at every moment in between.
func labelVM(ctx context.Context, c *vim25.Client, r LabelRequest) (any, error) {
	id := strings.TrimPrefix(r.ExpectName, managedPrefix)
	if !vmLabel.MatchString(r.Label) || strings.HasPrefix(strings.ToLower(r.Label), managedPrefix) || !serverUUID.MatchString(id) || id == r.ExpectName {
		return nil, &Failure{Code: "INVALID_REQUEST", Message: "a managed name and a valid label are required"}
	}
	vms, err := retrieve[mo.VirtualMachine](ctx, c, "VirtualMachine", []string{"name"})
	if err != nil {
		return nil, err
	}
	for _, v := range vms {
		if v.Self.Value != r.VM && strings.EqualFold(v.Name, r.Label) {
			return nil, &Failure{Code: "DUPLICATE_NAME", Message: "another VM has this name"}
		}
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
	write := func(values ...string) error {
		var extra []types.BaseOptionValue
		for i := 0; i < len(values); i += 2 {
			extra = append(extra, &types.OptionValue{Key: values[i], Value: values[i+1]})
		}
		task, err := vm.Reconfigure(ctx, types.VirtualMachineConfigSpec{ExtraConfig: extra})
		if err != nil {
			return err
		}
		return task.Wait(ctx)
	}
	if v.Name != r.Label {
		if err := write(labelID, id, labelNext, r.Label); err != nil {
			return nil, err
		}
		task, err := vm.Rename(ctx, r.Label)
		if err != nil {
			return nil, err
		}
		if err := task.Wait(ctx); err != nil {
			return nil, err
		}
	}
	if err := write(labelID, id, labelName, r.Label, labelNext, ""); err != nil {
		return nil, err
	}
	return map[string]any{"label": r.Label}, nil
}
