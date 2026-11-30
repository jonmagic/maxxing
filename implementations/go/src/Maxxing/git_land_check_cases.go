package main

import (
	"fmt"
	"strings"
)

func (f *landCheckFS) rejectLandPaths(p *pinnedGit) error {
	dir := strings.TrimSuffix(landCheckRoot, "/")
	protected := editPath(dir)
	if protected == nil {
		return fmt.Errorf("edit policy accepted pinned source directory %q", dir)
	}
	for _, tc := range []struct{ path, want string }{
		{landCheckRoot + "A.go", "aliased"}, {dir, protected.Error()},
	} {
		tree, err := p.stage([]gitLandEdit{{tc.path, []byte{}}}, landCheckPath)
		if failure := f.check("stage "+tc.path, err, tc.want); failure != nil {
			return failure
		}
		if tree != "" || f.exists || len(f.events) != 0 {
			return fmt.Errorf("stage %q entered the transaction or returned a tree: %q, events %v", tc.path, tree, f.events)
		}
	}
	return nil
}

func landCheckLanding(f *landCheckFS, p *pinnedGit, base, old, next, empty landCheckObject, before, after []landCheckObject) error {
	tree := after[0].id
	f.gate()
	f.pinnedWalk(p, base, before)
	f.objects(after...)
	f.objects(old, next, empty)
	f.gate()
	f.command(nil, []byte("patch"), "diff-tree", "-r", "-p", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--no-commit-id", "--src-prefix=a/", "--dst-prefix=b/", "--diff-algorithm=myers", before[0].id, tree, "--")
	f.gate()
	patch, err := p.diff(tree)
	if err := f.check("diff", err, ""); err != nil {
		return err
	}
	if string(patch) != "patch" {
		return fmt.Errorf("diff returned %q", patch)
	}
	for _, message := range []string{"", "a\x00b", strings.Repeat("x", 65537)} {
		_, err := p.candidateCommit(tree, message)
		if err := f.check("invalid candidate message", err, "invalid candidate message"); err != nil {
			return err
		}
	}
	candidate := landCheckCommit(tree, base.id)
	for i := 1; i < 32; i++ {
		p.landState(true).candidates[fmt.Sprintf("%040x", i)] = tree
	}
	for _, tc := range []struct {
		o    landCheckObject
		want string
	}{{landCheckCommit(before[0].id, base.id), "ancestry"}, {landCheckCommit(tree, base.id, base.id), "ancestry"}, {landCheckCommit(tree, old.id), "ancestry"}, {candidate, ""}} {
		message := strings.Repeat("x", 65536)
		f.gate()
		f.objects(base)
		f.objects(after...)
		f.objects(next, empty)
		f.gate()
		f.command([]byte(message), []byte(tc.o.id+"\n"), "commit-tree", tree, "-p", base.id, "--no-gpg-sign", "-F", "-")
		f.gate()
		f.objects(tc.o)
		if tc.want == "" {
			f.gate()
		}
		id, err := p.candidateCommit(tree, message)
		if err := f.check("candidate", err, tc.want); err != nil {
			return err
		}
		if tc.want == "" && id != candidate.id {
			return fmt.Errorf("candidate returned %q", id)
		}
	}
	f.gate()
	_, err = p.candidateCommit(tree, "another candidate")
	if err := f.check("32 candidates", err, "candidate limit"); err != nil {
		return err
	}
	for _, label := range []string{"moved main", "changed snapshot", "success"} {
		if label == "moved main" {
			f.moved = newPinCheck(candidate.id, pinCheckConfig)
		}
		f.gate()
		f.objects(candidate)
		f.objects(after...)
		f.objects(next, empty, old, next, empty)
		f.gate()
		want := "changed before CAS"
		if label == "success" {
			want = ""
			f.command(nil, nil, "update-ref", "--no-deref", "refs/heads/main", candidate.id, base.id)
		} else if label == "changed snapshot" {
			f.after = func(op string) {
				if op == "cat-file" {
					_ = f.change()
				}
			}
		}
		err := p.compareAndSwap(base.id, candidate.id)
		f.moved, f.after = nil, nil
		if err := f.check("CAS "+label, err, want); err != nil {
			return err
		}
	}
	return f.checkLandBudgets(p, base.id)
}

func (f *landCheckFS) checkLandBudgets(p *pinnedGit, base string) error {
	for _, tc := range []struct {
		shared, separate int
		want             string
	}{{0, 0, ""}, {1, 0, "budget"}, {0, 1, "changed blob byte limit"}} {
		var records []byte
		var leaves []landCheckObject
		var remembered []string
		treeSize := 6 * len(gitFixtureRecord("100644", "a", base))
		for i, size := range []int{7 << 20, 7 << 20, 7 << 20, 7 << 20, (4 << 20) - treeSize + tc.shared} {
			data := make([]byte, size)
			data[0] = byte(i)
			blob := landCheckObj("blob", data)
			leaves, remembered = append(leaves, blob), append(remembered, blob.id)
			records = append(records, gitFixtureRecord("100644", string(rune('a'+i)), blob.id)...)
		}
		records = append(records, gitFixtureRecord("100644", "z", leaves[0].id)...)
		tree, extra := landCheckObj("tree", records), landCheckObj("blob", make([]byte, treeSize+tc.separate))
		candidate := landCheckCommit(tree.id, base)
		state := p.landState(false)
		state.staged = map[string][]string{tree.id: append(remembered, extra.id)}
		state.candidates = map[string]string{candidate.id: tree.id}
		f.gate()
		f.objects(candidate, tree)
		f.objects(leaves...)
		if tc.shared == 0 {
			f.objects(leaves...)
			f.objects(extra)
		}
		if tc.want == "" {
			f.gate()
			f.command(nil, nil, "update-ref", "--no-deref", "refs/heads/main", candidate.id, base)
		}
		if err := f.check(fmt.Sprintf("CAS budgets (shared +%d, remembered +%d)", tc.shared, tc.separate), p.compareAndSwap(base, candidate.id), tc.want); err != nil {
			return err
		}
	}
	return nil
}
