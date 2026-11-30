package main

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
	"unsafe"
)

const (
	landCheckRoot = "implementations/go/src/Maxxing/"
	landCheckDir  = "/land-private"
	landCheckPath = landCheckDir + "/index"
	landCheckHead = "444952430000000200000000"
	landCheckSum  = "39d890139ee5356c7ef572216cebcd27aa41f9df"
)

var landCheckIndex, _ = hex.DecodeString(landCheckHead + landCheckSum)

type landCheckFS struct {
	*pinCheckFS
	parent, file gitStorageStat
	events       []string
	bad          error
	fail         string
	exists       bool
	moved        *pinCheckFS
	after        func(string)
}

func (f *landCheckFS) event(s string) { f.events = append(f.events, s) }

func (f *landCheckFS) check(label string, err error, want string) error {
	if f.bad != nil {
		return fmt.Errorf("%s: %w", label, f.bad)
	}
	return f.finish(label, err, want)
}

func (f *landCheckFS) Lstat(path string) (gitStorageStat, error) {
	switch path {
	case landCheckDir:
		f.event("parent")
		return f.parent, nil
	case landCheckPath + ".lock":
		f.event("lock")
		switch f.fail {
		case "lock":
			return f.file, nil
		case "lock error":
			return f.file, os.ErrPermission
		}
		return f.file, os.ErrNotExist
	case landCheckPath:
		f.event("index")
		if f.exists && f.fail != "index" {
			return f.file, nil
		}
		return f.file, os.ErrNotExist
	}
	if f.moved != nil && strings.HasSuffix(path, "/refs/heads/main") {
		return f.moved.Lstat(path)
	}
	return f.pinCheckFS.Lstat(path)
}

func (f *landCheckFS) Open(path string, flags int) (gitStorageFile, error) {
	if f.moved != nil && strings.HasSuffix(path, "/refs/heads/main") {
		return f.moved.Open(path, flags)
	}
	return f.pinCheckFS.Open(path, flags)
}

func (f *landCheckFS) createIndex(path string, flags int, mode os.FileMode) (io.WriteCloser, error) {
	f.event("create")
	if path != landCheckPath || flags != os.O_WRONLY|os.O_CREATE|os.O_EXCL || mode != 0600 || f.exists {
		f.bad = fmt.Errorf("unexpected index create: %q %#x %#o", path, flags, mode)
		return nil, f.bad
	}
	if f.fail == "create" {
		return nil, os.ErrExist
	}
	f.exists = true
	return f, nil
}

func (f *landCheckFS) Write(data []byte) (int, error) {
	f.event("write")
	if !bytes.Equal(data, landCheckIndex) {
		f.bad = fmt.Errorf("unexpected index bytes: %x", data)
		return 0, f.bad
	}
	if f.fail == "write" {
		return len(data) - 1, nil
	}
	return len(data), nil
}

func (f *landCheckFS) Close() error {
	f.event("close")
	if f.fail == "close" {
		return os.ErrPermission
	}
	return nil
}

func (f *landCheckFS) unlinkIndex(path string) error {
	f.event("unlink")
	if path != landCheckPath || !f.exists {
		f.bad = fmt.Errorf("unexpected index unlink: %q", path)
		return f.bad
	}
	if f.fail == "unlink" {
		return os.ErrPermission
	}
	f.exists = false
	return nil
}

func (f *landCheckFS) invoke(o CommandOptions) (CommandResult, error) {
	fields := gitPinOptionFields(&o)
	op := ""
find:
	for _, arg := range fields[0].Interface().([]string) {
		switch arg {
		case "config", "cat-file", "read-tree", "hash-object", "update-index", "write-tree", "diff-tree", "commit-tree", "update-ref":
			op = arg
			break find
		}
	}
	f.event(op)
	var indexes []string
	env := fields[2]
	if env.Kind() == reflect.Map {
		key := reflect.ValueOf("GIT_INDEX_FILE")
		if value := env.MapIndex(key); value.IsValid() {
			indexes = append(indexes, value.String())
			env.SetMapIndex(key, reflect.Value{})
		}
	} else {
		clean := reflect.MakeSlice(env.Type(), 0, env.Len())
		for i := 0; i < env.Len(); i++ {
			if value, ok := strings.CutPrefix(env.Index(i).String(), "GIT_INDEX_FILE="); ok {
				indexes = append(indexes, value)
			} else {
				clean = reflect.Append(clean, env.Index(i))
			}
		}
		env.Set(clean)
	}
	indexed := op == "read-tree" || op == "update-index" || op == "write-tree"
	if indexed && (len(indexes) != 1 || indexes[0] != landCheckPath) || !indexed && len(indexes) != 0 {
		f.bad = fmt.Errorf("wrong GIT_INDEX_FILE values for %s: %q", op, indexes)
	}
	result, err := f.pinCheckFS.invoke(o)
	if op == "read-tree" && f.fail == "owner permissions" {
		f.parent.mode &^= 0200 // 0700 to 0500 without replacing the directory.
	}
	if op == "write-tree" && (f.fail == "dev" || f.fail == "ino") {
		field := gitLandField(reflect.ValueOf(&f.parent).Elem(), f.fail, map[string]string{"dev": "device", "ino": "inode"}[f.fail])
		if !field.IsValid() {
			f.bad = fmt.Errorf("cannot replace scratch parent %s", f.fail)
		} else {
			field = reflect.NewAt(field.Type(), unsafe.Pointer(field.UnsafeAddr())).Elem()
			gitPinSetNumber(field, int64(gitPinNumber(field)^1))
		}
	}
	if f.after != nil {
		f.after(op)
	}
	return result, err
}

type landCheckObject struct {
	id   string
	step pinCheckObject
}

func landCheckObj(kind string, body []byte) landCheckObject {
	return landCheckObject{digest(kind, body), pinCheckObjectOf(kind, body)}
}

func landCheckTree(body []byte) []landCheckObject {
	objects := []landCheckObject{landCheckObj("tree", body)}
	for _, path := range []string{"Maxxing", "src", "go", "implementations"} {
		o := landCheckObj("tree", gitFixtureRecord("40000", path, objects[0].id))
		objects = append([]landCheckObject{o}, objects...)
	}
	return objects
}

func landCheckCommit(tree string, parents ...string) landCheckObject {
	body := "tree " + tree + "\n"
	for _, parent := range parents {
		body += "parent " + parent + "\n"
	}
	return landCheckObj("commit", []byte(body+"author A <a@example.invalid> 1 +0000\ncommitter A <a@example.invalid> 1 +0000\n\nmessage\n"))
}

func (f *landCheckFS) objects(objects ...landCheckObject) {
	for _, o := range objects {
		f.object(o.step)
	}
}

func landCheckPin(commit landCheckObject, objects ...landCheckObject) (*landCheckFS, *pinnedGit, error) {
	f := &landCheckFS{pinCheckFS: newPinCheck(commit.id, pinCheckConfig)}
	var err error
	if f.parent, err = f.pinCheckFS.Lstat(stRoot); err != nil {
		return nil, nil, err
	}
	if f.file, err = f.pinCheckFS.Lstat(stRoot + "/config"); err != nil {
		return nil, nil, err
	}
	f.parent.mode = f.parent.mode&^0777 | 0700
	f.file.mode = f.file.mode&^0777 | 0600
	plan := []pinCheckObject{commit.step}
	for _, o := range objects {
		plan = append(plan, o.step)
	}
	f.planPin(plan...)
	owner := uint32(gitPinNumber(gitLandField(reflect.ValueOf(f.parent), "uid", "owner")))
	pin, err := pinGitWith(stRoot, f, owner, f.invoke)
	f.events = nil
	return f, pin, f.check("pin fixture", err, "")
}

func (f *landCheckFS) pinnedWalk(p *pinnedGit, commit landCheckObject, tree []landCheckObject) {
	_, id := p.landIDs()
	if oid(id) != nil {
		f.objects(commit)
	}
	f.objects(tree...)
}

func landCheckPolicies() error {
	for _, path := range []string{"/tmp/a", "/tmp/_a-.1", "/git-other/index"} {
		if err := gitLandIndexPath("/git", path); err != nil {
			return err
		}
	}
	for _, path := range []string{"index", "/git", "/git/index", "/tmp/../index", "/tmp/index/", "/tmp/.index", "/tmp/-index", "/tmp/a b", "/tmp/a\n", "/tmp/a\r", "/tmp/a\x00", "/"} {
		if gitLandIndexPath("/git", path) == nil {
			return fmt.Errorf("unsafe index path accepted: %q", path)
		}
	}
	for _, tc := range []struct {
		path string
		ok   bool
	}{{"/git", false}, {"/git/index", false}, {"/git-other/index", true}} {
		if err := gitLandIndexPath("/git/", tc.path); (err == nil) != tc.ok {
			return fmt.Errorf("index path %q with trailing slash in store: want allowed=%t, got %v", tc.path, tc.ok, err)
		}
	}
	flags, mode, data := gitLandIndexCreate()
	if flags != os.O_WRONLY|os.O_CREATE|os.O_EXCL || mode != 0600 || !bytes.Equal(data, landCheckIndex) {
		return fmt.Errorf("empty index policy: flags=%#x mode=%#o bytes=%x", flags, mode, data)
	}
	id := strings.Repeat("a", 40)
	if got, err := gitLandAnswer([]byte(id + "\n")); err != nil || got != id {
		return fmt.Errorf("valid ID reply: %q, %v", got, err)
	}
	for _, reply := range []string{id, id + "\r\n", id + "\n\n", strings.ToUpper(id) + "\n", gitLandZero + "\n", strings.Repeat("g", 40) + "\n"} {
		if _, err := gitLandAnswer([]byte(reply)); err == nil {
			return fmt.Errorf("invalid ID reply accepted: %q", reply)
		}
	}
	a, b, d := landCheckRoot+"a.go", landCheckRoot+"b.go", landCheckRoot+"dir.go"
	if checkPath(d, "40000") == nil {
		return fmt.Errorf("tree validation admitted a directory at editable path %q", d)
	}
	original := map[string]gitLandEntry{a: {mode: "100755"}, d: {mode: "40000"}}
	invalid := map[string][]gitLandEdit{
		"empty": nil, "count": make([]gitLandEdit, 257), "outside": {{"outside.go", []byte{}}},
		"protected": {{landCheckRoot + "AGENTS.md", []byte{}}}, "alias": {{landCheckRoot + "A.go", []byte{}}},
		"duplicate": {{b, []byte{}}, {b, []byte{}}}, "folded duplicate": {{b, []byte{}}, {landCheckRoot + "B.go", []byte{}}},
		"directory": {{d, []byte{}}}, "missing deletion": {{b, nil}}, "aggregate": {{a, make([]byte, 4<<20)}, {b, []byte{1}}},
	}
	for name, edits := range invalid {
		if _, err := gitLandAuthorize(edits, original); err == nil {
			return fmt.Errorf("invalid authorization accepted: %s", name)
		}
	}
	limit := make([]gitLandEdit, 256)
	for i := range limit {
		limit[i] = gitLandEdit{fmt.Sprintf("%sa%d.go", landCheckRoot, i), []byte{}}
	}
	limit[0].content = make([]byte, 4<<20)
	out, err := gitLandAuthorize(limit, original)
	if err != nil {
		return fmt.Errorf("inclusive edit limits: %w", err)
	}
	limit[0].content[0] = 1
	if out[0].content[0] != 0 || out[1].content == nil {
		return errors.New("authorization did not copy bytes or preserve an empty blob")
	}
	return nil
}

func goGitLandFixture() error {
	if err := landCheckPolicies(); err != nil {
		return err
	}
	old, next, empty := landCheckObj("blob", []byte("old")), landCheckObj("blob", []byte("new")), landCheckObj("blob", nil)
	before := landCheckTree(append(gitFixtureRecord("100755", "a.go", old.id), gitFixtureRecord("100644", "d.go", old.id)...))
	after := landCheckTree(append(gitFixtureRecord("100755", "a.go", next.id), gitFixtureRecord("100644", "b.go", empty.id)...))
	base := landCheckCommit(before[0].id)
	edits := []gitLandEdit{{landCheckRoot + "a.go", []byte("new")}, {landCheckRoot + "d.go", nil}, {landCheckRoot + "b.go", []byte{}}}
	for _, failure := range []string{"nonprivate parent", "lock", "lock error", "create", "write", "close", "index", "unlink", "collateral directory", "collateral file", "bytes", "mode", "dev", "ino", "owner permissions", ""} {
		f, p, err := landCheckPin(base, append(before, old)...)
		if err != nil {
			return err
		}
		if failure == "" {
			if err := f.rejectLandPaths(p); err != nil {
				return err
			}
			for i := 1; i < 32; i++ {
				p.landState(true).staged[fmt.Sprintf("%040x", i)] = nil
			}
		}
		f.fail = failure
		if failure == "nonprivate parent" {
			f.parent.mode |= 0040
		}
		f.gate()
		claimed, want := after[0].id, map[string]string{"nonprivate parent": "index requires a private directory", "lock": "occupied", "lock error": "inspect index lock", "create": "create index", "write": "short write", "close": "initialize index"}[failure]
		if want == "" {
			claimed, want = f.planLandStage(p, base, next, empty, before, after, edits)
		}
		tree, err := p.stage(edits, landCheckPath)
		if failure := f.check("stage "+failure, err, want); failure != nil {
			return failure
		}
		if check := f.checkScratchEvents(); check != nil {
			return check
		}
		if failure == "" || failure == "owner permissions" {
			if tree != after[0].id {
				return fmt.Errorf("stage %q returned tree %q, want %q", failure, tree, after[0].id)
			}
			if failure == "owner permissions" {
				continue
			}
			f.gate()
			_, err := p.stage(edits, landCheckPath)
			if err := f.check("32 staged trees", err, "staged tree limit"); err != nil {
				return err
			}
			return landCheckLanding(f, p, base, old, next, empty, before, after)
		}
		if failure == "unlink" && (tree != "" || !errors.Is(err, os.ErrPermission)) {
			return fmt.Errorf("unlink failure returned tree %q and error %v", tree, err)
		}
		if failure == "index" && (tree != "" || !strings.HasPrefix(err.Error(), "inspect index:") ||
			!strings.Contains(err.Error(), "\nindex cleanup: inspect index:")) {
			return fmt.Errorf("absent index must fail both the command check and cleanup: tree %q, error %v", tree, err)
		}
		f.gate()
		_, err = p.diff(claimed)
		if err := f.check("failed stage not registered", err, "not staged"); err != nil {
			return err
		}
	}
	return nil
}

func (f *landCheckFS) checkScratchEvents() error {
	events := strings.Join(f.events, " ")
	end := map[string]string{
		"write": "create write close parent index unlink", "close": "create write close parent index unlink",
		"index": "config parent index parent index", "dev": "config parent", "ino": "config parent",
		"": "config parent index unlink", "unlink": "config parent index unlink", "owner permissions": "config parent index unlink",
	}[f.fail]
	left := f.fail == "index" || f.fail == "unlink" || f.fail == "dev" || f.fail == "ino"
	if f.exists != left || !strings.HasSuffix(events, end) || f.fail == "nonprivate parent" && events != "config parent" {
		return fmt.Errorf("stage %q: incorrect index cleanup: %s", f.fail, events)
	}
	if (f.fail == "" || f.fail == "unlink" || f.fail == "owner permissions") && (!strings.Contains(events, "parent lock create write close cat-file") ||
		!strings.Contains(events, "config parent index read-tree config hash-object config config hash-object config parent index update-index config parent index write-tree config")) {
		return fmt.Errorf("stage %q command and cleanup order: %s", f.fail, events)
	}
	return nil
}

func (f *landCheckFS) planLandStage(p *pinnedGit, base, next, empty landCheckObject, before, after []landCheckObject, edits []gitLandEdit) (string, string) {
	walk, leaves := after, []landCheckObject{next, empty}
	want := map[string]string{
		"collateral directory": "collateral tree change", "collateral file": "staged paths differ",
		"bytes": "staged bytes differ", "mode": "staged mode differs", "unlink": "index cleanup",
		"dev": "index cleanup: index directory changed", "ino": "index cleanup: index directory changed",
	}[f.fail]
	files := func(mode, b string) []byte {
		return append(gitFixtureRecord(mode, "a.go", next.id), gitFixtureRecord("100644", "b.go", b)...)
	}
	switch f.fail {
	case "collateral directory":
		dir := landCheckObj("tree", nil)
		root := append(gitFixtureRecord("40000", "implementations", after[1].id), gitFixtureRecord("40000", "z", dir.id)...)
		walk, leaves = append(append([]landCheckObject{landCheckObj("tree", root)}, after[1:]...), dir), nil
	case "collateral file":
		walk, leaves = landCheckTree(append(files("100755", empty.id), gitFixtureRecord("100644", "z.go", empty.id)...)), nil
	case "bytes":
		walk, leaves = landCheckTree(files("100755", next.id)), []landCheckObject{next, next}
	case "mode":
		walk, leaves = landCheckTree(files("100644", empty.id)), nil
	}
	f.pinnedWalk(p, base, before)
	f.gate()
	if f.fail == "index" {
		return walk[0].id, "inspect index"
	}
	f.command(nil, nil, "read-tree", before[0].id)
	for i, id := range []string{next.id, gitLandZero, empty.id} {
		f.gate()
		if i != 1 {
			f.command(edits[i].content, []byte(id+"\n"), "hash-object", "-w", "--no-filters", "--stdin")
		}
	}
	input := "100755 " + next.id + "\t" + edits[0].path + "\x000 " + gitLandZero + "\t" + edits[1].path + "\x00100644 " + empty.id + "\t" + edits[2].path + "\x00"
	f.gate()
	f.command([]byte(input), nil, "update-index", "-z", "--index-info")
	f.gate()
	f.command(nil, []byte(walk[0].id+"\n"), "write-tree")
	f.gate()
	f.objects(walk...)
	f.objects(leaves...)
	switch f.fail {
	case "", "unlink", "dev", "ino", "owner permissions":
		f.gate()
	}
	return walk[0].id, want
}
