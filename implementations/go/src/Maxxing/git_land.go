package main

import (
	"bytes"
	"errors"
	"fmt"
	"strings"
)

type gitLandEdit struct {
	path    string
	content []byte
}

const (
	gitLandLimit  = 32
	gitLandBudget = 32 << 20
	gitLandZero   = "0000000000000000000000000000000000000000"
)

type gitLandEntry struct {
	mode string
	id   string
}

type gitLandState struct {
	staged     map[string][]string
	candidates map[string]string
}

func gitLandAuthorize(edits []gitLandEdit, original map[string]gitLandEntry) ([]gitLandEdit, error) {
	if len(edits) == 0 || len(edits) > 256 {
		return nil, errors.New("invalid edit count")
	}
	spellings := make(map[string]string, len(original))
	for path := range original {
		spellings[gitFold(path)] = path
	}
	seen := make(map[string]bool, len(edits))
	out := make([]gitLandEdit, 0, len(edits))
	remaining := 4 << 20
	for _, edit := range edits {
		if err := editPath(edit.path); err != nil {
			return nil, err
		}
		key := gitFold(edit.path)
		old := spellings[key]
		if seen[key] || old != "" && old != edit.path || original[edit.path].mode == "40000" {
			return nil, fmt.Errorf("aliased, directory or duplicate edit: %q", edit.path)
		}
		seen[key] = true
		if edit.content == nil && old == "" {
			return nil, fmt.Errorf("deletion of absent path: %q", edit.path)
		}
		if len(edit.content) > remaining {
			return nil, errors.New("edit content exceeds 4 MiB")
		}
		remaining -= len(edit.content)
		out = append(out, gitLandEdit{edit.path, bytes.Clone(edit.content)})
	}
	return out, nil
}

func (p *pinnedGit) landTree(id string, remaining *int) (gitTree, error) {
	return treeEntries(id, func(id string) ([]byte, error) {
		return p.object("tree", id)
	}, remaining)
}

func (p *pinnedGit) landWalk(id string) (gitTree, error) {
	remaining := gitLandBudget
	return p.landTree(id, &remaining)
}

func (p *pinnedGit) landVerifyTree(id string) error {
	remaining := gitLandBudget
	tree, err := p.landTree(id, &remaining)
	if err != nil {
		return err
	}
	return verifyTreeLeaves(tree, func(id string) ([]byte, error) {
		return p.object("blob", id)
	}, &remaining)
}

func (p *pinnedGit) landVerifyBlobs(ids []string) error {
	remaining := gitLandBudget
	for _, id := range ids {
		body, err := p.verified("blob", id)
		if err != nil {
			return err
		}
		if err := gitCharge(&remaining, len(body)); err != nil {
			return fmt.Errorf("changed blob byte limit: %w", err)
		}
	}
	return nil
}

func (p *pinnedGit) stage(edits []gitLandEdit, indexPath string) (string, error) {
	authorized, err := gitLandAuthorize(edits, p.landPinnedPaths())
	if err != nil {
		return "", err
	}
	snapshot, err := p.begin()
	if err != nil {
		return "", err
	}
	defer p.landEnd()
	state := p.landState(false)
	if state != nil && len(state.staged) >= gitLandLimit {
		return "", errors.New("staged tree limit")
	}
	tree, blobs, err := p.landStage(authorized, indexPath, snapshot)
	if err != nil {
		return "", err
	}
	p.landState(true).staged[tree] = blobs
	return tree, nil
}

func (p *pinnedGit) landStage(edits []gitLandEdit, path, snapshot string) (tree string, blobs []string, err error) {
	store, fs, owner := p.landStorage()
	index, err := gitLandOpenIndex(store, path, fs, owner)
	if err != nil {
		return "", nil, err
	}
	defer func() {
		if cleanup := index.cleanup(); cleanup != nil {
			err = errors.Join(err, fmt.Errorf("index cleanup: %w", cleanup))
		}
	}()
	if err := index.initialize(); err != nil {
		return "", nil, fmt.Errorf("initialize index: %w", err)
	}
	pinned, err := p.landPinnedTree()
	if err != nil {
		return "", nil, err
	}
	before, err := p.landWalk(pinned)
	if err != nil {
		return "", nil, err
	}
	if err := p.unchanged(snapshot); err != nil {
		return "", nil, err
	}
	original := gitLandEntries(before)
	if _, err := p.landIndexCommand(index, []string{"read-tree", pinned}, nil); err != nil {
		return "", nil, err
	}
	var records bytes.Buffer
	for _, edit := range edits {
		if _, _, err := p.gate(); err != nil {
			return "", nil, err
		}
		mode, id := "0", gitLandZero
		if edit.content != nil {
			mode = original[edit.path].mode
			if mode == "" {
				mode = "100644"
			}
			id, err = p.landWriteID([]string{"hash-object", "-w", "--no-filters", "--stdin"}, edit.content)
			if err != nil {
				return "", nil, err
			}
			if _, err := authenticate("blob", id, edit.content); err != nil {
				return "", nil, err
			}
		}
		fmt.Fprintf(&records, "%s %s\t%s\x00", mode, id, edit.path)
	}
	if _, _, err := p.gate(); err != nil {
		return "", nil, err
	}
	if _, err := p.landIndexCommand(index, []string{"update-index", "-z", "--index-info"}, records.Bytes()); err != nil {
		return "", nil, err
	}
	if _, _, err := p.gate(); err != nil {
		return "", nil, err
	}
	reply, err := p.landIndexCommand(index, []string{"write-tree"}, nil)
	if err != nil {
		return "", nil, err
	}
	tree, err = gitLandAnswer(reply)
	if err != nil {
		return "", nil, err
	}
	_, written, err := p.gate()
	if err != nil {
		return "", nil, err
	}
	after, err := p.landWalk(tree)
	if err != nil {
		return "", nil, err
	}
	blobs, err = p.landCheckEdits(original, gitLandEntries(after), edits)
	if err != nil {
		return "", nil, err
	}
	if err := p.unchanged(written); err != nil {
		return "", nil, err
	}
	return tree, blobs, nil
}

func (p *pinnedGit) landCheckEdits(before, after map[string]gitLandEntry, edits []gitLandEdit) ([]string, error) {
	ancestors := make(map[string]bool)
	for _, edit := range edits {
		for path := edit.path; ; {
			i := strings.LastIndexByte(path, '/')
			if i < 0 {
				break
			}
			path = path[:i]
			ancestors[path] = true
		}
	}
	changed := make(map[string]bool)
	check := func(path string) error {
		a, b := before[path], after[path]
		if a == b {
			return nil
		}
		if (a.mode == "" || a.mode == "40000") && (b.mode == "" || b.mode == "40000") {
			if !ancestors[path] {
				return fmt.Errorf("collateral tree change at %q", path)
			}
		} else {
			changed[path] = true
		}
		return nil
	}
	for path := range before {
		if err := check(path); err != nil {
			return nil, err
		}
	}
	for path := range after {
		if _, exists := before[path]; !exists {
			if err := check(path); err != nil {
				return nil, err
			}
		}
	}
	if len(changed) != len(edits) {
		return nil, errors.New("staged paths differ from authorized edits")
	}
	for _, edit := range edits {
		if !changed[edit.path] {
			return nil, fmt.Errorf("staged paths omit edit %q", edit.path)
		}
	}
	var blobs []string
	seen := make(map[string]bool)
	for _, edit := range edits {
		old, next := before[edit.path], after[edit.path]
		mode := old.mode
		if mode == "" {
			mode = "100644"
		}
		if edit.content == nil {
			if next.mode != "" {
				return nil, fmt.Errorf("staged deletion still exists: %q", edit.path)
			}
		} else {
			if next.mode != mode {
				return nil, fmt.Errorf("staged mode differs for %q", edit.path)
			}
			got, err := p.verified("blob", next.id)
			if err != nil {
				return nil, err
			}
			if !bytes.Equal(got, edit.content) {
				return nil, fmt.Errorf("staged bytes differ for %q", edit.path)
			}
		}
		for _, id := range []string{old.id, next.id} {
			if id != "" && !seen[id] {
				seen[id] = true
				blobs = append(blobs, id)
			}
		}
	}
	return blobs, nil
}

func (p *pinnedGit) diff(tree string) ([]byte, error) {
	snapshot, err := p.begin()
	if err != nil {
		return nil, err
	}
	defer p.landEnd()
	blobs, err := p.landStaged(tree)
	if err != nil {
		return nil, err
	}
	pinned, err := p.landPinnedTree()
	if err != nil {
		return nil, err
	}
	if _, err := p.landWalk(pinned); err != nil {
		return nil, err
	}
	if _, err := p.landWalk(tree); err != nil {
		return nil, err
	}
	if err := p.landVerifyBlobs(blobs); err != nil {
		return nil, err
	}
	if err := p.unchanged(snapshot); err != nil {
		return nil, err
	}
	patch, err := p.git(false, patchArgs(pinned, tree), nil)
	if err != nil {
		return nil, err
	}
	if err := p.unchanged(snapshot); err != nil {
		return nil, err
	}
	return patch, nil
}

func (p *pinnedGit) candidateCommit(tree, message string) (string, error) {
	if len(message) == 0 || len(message) > 65536 || strings.IndexByte(message, 0) >= 0 {
		return "", errors.New("invalid candidate message")
	}
	snapshot, err := p.begin()
	if err != nil {
		return "", err
	}
	defer p.landEnd()
	if _, err := p.landStaged(tree); err != nil {
		return "", err
	}
	state := p.landState(false)
	if len(state.candidates) >= gitLandLimit {
		return "", errors.New("candidate limit")
	}
	commit, _ := p.landIDs()
	if _, err := p.verified("commit", commit); err != nil {
		return "", err
	}
	if err := p.landVerifyTree(tree); err != nil {
		return "", err
	}
	if err := p.unchanged(snapshot); err != nil {
		return "", err
	}
	id, err := p.landWriteID([]string{"commit-tree", tree, "-p", commit, "--no-gpg-sign", "-F", "-"}, []byte(message))
	if err != nil {
		return "", err
	}
	_, written, err := p.gate()
	if err != nil {
		return "", err
	}
	if err := p.landAncestry(id, tree, commit); err != nil {
		return "", err
	}
	if err := p.unchanged(written); err != nil {
		return "", err
	}
	state.candidates[id] = tree
	return id, nil
}

func (p *pinnedGit) landAncestry(id, tree, parent string) error {
	body, err := p.verified("commit", id)
	if err != nil {
		return err
	}
	got, parents, _, err := commitBody(body)
	if err != nil {
		return err
	}
	if got != tree || len(parents) != 1 || parents[0] != parent {
		return errors.New("invalid candidate ancestry")
	}
	return nil
}

func (p *pinnedGit) compareAndSwap(oldTip, newTip string) error {
	snapshot, err := p.begin()
	if err != nil {
		return err
	}
	defer p.landEnd()
	commit, _ := p.landIDs()
	state := p.landState(false)
	if oldTip != commit || state == nil || state.candidates[newTip] == "" {
		return errors.New("CAS is not for this pinned candidate")
	}
	tree := state.candidates[newTip]
	if err := p.landAncestry(newTip, tree, commit); err != nil {
		return err
	}
	if err := p.landVerifyTree(tree); err != nil {
		return err
	}
	blobs, err := p.landStaged(tree)
	if err != nil {
		return err
	}
	if err := p.landVerifyBlobs(blobs); err != nil {
		return err
	}
	tip, current, err := p.gate()
	if err != nil {
		return err
	}
	if current != snapshot || tip != oldTip {
		return errors.New("repository or main changed before CAS")
	}
	_, err = p.git(false, []string{"update-ref", "--no-deref", "refs/heads/main", newTip, oldTip}, nil)
	return err
}

func (p *pinnedGit) landStaged(tree string) ([]string, error) {
	if state := p.landState(false); state != nil {
		if blobs, ok := state.staged[tree]; ok {
			return blobs, nil
		}
	}
	return nil, errors.New("tree was not staged by this pin")
}
