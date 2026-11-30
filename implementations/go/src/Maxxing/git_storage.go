package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

const (
	gitStorageLimit = 100000
	gitStorageHEAD  = "ref: refs/heads/main\n"
)

type gitStorageStat struct {
	dev, ino uint64
	mode     uint32
	uid, gid uint32
	nlink    uint64
	size     int64
	mtime    int64
	ctime    int64
}

type gitStorageFS interface {
	Lstat(path string) (gitStorageStat, error)
	PhysicalPath(path string) (string, error)
	ReadDir(path string, visit func(name string) error) error
	Open(path string, flags int) (gitStorageFile, error)
}

type gitStorageFile interface {
	Stat() (gitStorageStat, error)
	Read(p []byte) (int, error)
	Close() error
}

type osGitStorageFS struct{}

type osGitStorageFile struct{ *os.File }

func gitStorageMetadata(info os.FileInfo, err error) (gitStorageStat, error) {
	if err != nil {
		return gitStorageStat{}, err
	}
	raw, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return gitStorageStat{}, fmt.Errorf("no Unix metadata for %q", info.Name())
	}
	// Go exposes the same Unix timestamp under different field names on Linux and Darwin.
	change := reflect.ValueOf(raw).Elem().FieldByName("Ctim")
	if !change.IsValid() {
		change = reflect.ValueOf(raw).Elem().FieldByName("Ctimespec")
	}
	if !change.IsValid() {
		return gitStorageStat{}, fmt.Errorf("no Unix change time for %q", info.Name())
	}
	ct, ok := change.Interface().(syscall.Timespec)
	if !ok {
		return gitStorageStat{}, fmt.Errorf("unsupported Unix change time for %q", info.Name())
	}
	return gitStorageStat{
		dev: uint64(raw.Dev), ino: uint64(raw.Ino), mode: uint32(raw.Mode),
		uid: raw.Uid, gid: raw.Gid, nlink: uint64(raw.Nlink), size: info.Size(),
		mtime: info.ModTime().UnixNano(), ctime: int64(ct.Sec)*1e9 + int64(ct.Nsec),
	}, nil
}

func (osGitStorageFS) Lstat(path string) (gitStorageStat, error) {
	return gitStorageMetadata(os.Lstat(path))
}

func (osGitStorageFS) PhysicalPath(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	return filepath.Abs(resolved)
}

func (osGitStorageFS) ReadDir(path string, visit func(string) error) (err error) {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer func() {
		if closeErr := dir.Close(); closeErr != nil {
			err = errors.Join(err, closeErr)
		}
	}()
	for {
		names, readErr := dir.Readdirnames(128)
		for _, name := range names {
			if err := visit(name); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

func (osGitStorageFS) Open(path string, flags int) (gitStorageFile, error) {
	file, err := os.OpenFile(path, flags, 0)
	if err != nil {
		return nil, err
	}
	return osGitStorageFile{file}, nil
}

func (f osGitStorageFile) Stat() (gitStorageStat, error) {
	return gitStorageMetadata(f.File.Stat())
}

func safeType(stat gitStorageStat, kind string, owner uint32) bool {
	if stat.uid != owner || stat.mode&0o7022 != 0 {
		return false
	}
	switch kind {
	case "directory":
		return stat.mode&syscall.S_IFMT == syscall.S_IFDIR
	case "file":
		return stat.mode&syscall.S_IFMT == syscall.S_IFREG && stat.nlink == 1
	default:
		return false
	}
}

func stamp(stat gitStorageStat) string {
	return fmt.Sprintf("%d:%d:%d:%d:%d:%d:%d:%d:%d",
		stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtime, stat.ctime)
}

func exact(fs gitStorageFS, path string, kind string, owner uint32) (gitStorageStat, error) {
	stat, err := fs.Lstat(path)
	if err != nil {
		return gitStorageStat{}, fmt.Errorf("lstat %q: %w", path, err)
	}
	if !safeType(stat, kind, owner) {
		return gitStorageStat{}, fmt.Errorf("unsafe %s: %q", kind, path)
	}
	physical, err := fs.PhysicalPath(path)
	if err != nil {
		return gitStorageStat{}, fmt.Errorf("resolve %q: %w", path, err)
	}
	if physical != path {
		return gitStorageStat{}, fmt.Errorf("inexact physical path for %q: %q", path, physical)
	}
	return stat, nil
}

func gitStorageOpenFlags() int {
	return syscall.O_RDONLY | syscall.O_NOFOLLOW | syscall.O_NONBLOCK
}

func smallFile(fs gitStorageFS, path string, max int, owner uint32) (data []byte, err error) {
	before, err := exact(fs, path, "file", owner)
	if err != nil {
		return nil, err
	}
	if before.size > int64(max) {
		return nil, fmt.Errorf("oversized file: %q", path)
	}
	file, err := fs.Open(path, gitStorageOpenFlags())
	if err != nil {
		return nil, fmt.Errorf("open %q: %w", path, err)
	}
	defer func() {
		if closeErr := file.Close(); closeErr != nil {
			data = nil
			err = errors.Join(err, fmt.Errorf("close %q: %w", path, closeErr))
		}
	}()
	initial := stamp(before)
	changed := fmt.Errorf("changed file: %q", path)
	checkHandle := func() error {
		current, err := file.Stat()
		if err != nil {
			return fmt.Errorf("stat open file %q: %w", path, err)
		}
		if stamp(current) != initial {
			return changed
		}
		return nil
	}
	if err := checkHandle(); err != nil {
		return nil, err
	}
	bytes := make([]byte, max+1)
	length := 0
	for length < len(bytes) {
		n, err := file.Read(bytes[length:])
		length += n
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("read %q: %w", path, err)
		}
	}
	if int64(length) != before.size {
		return nil, changed
	}
	if err := checkHandle(); err != nil {
		return nil, err
	}
	after, err := exact(fs, path, "file", owner)
	if err != nil {
		return nil, err
	}
	if stamp(after) != initial {
		return nil, changed
	}
	return bytes[:length], nil
}

func legacyOkay(kind string, count int) bool {
	return kind == "absent" || kind == "directory" && count == 0
}

func gitStorageWalk(fs gitStorageFS, path string, visit func(name string) error) error {
	count := 0
	err := fs.ReadDir(path, func(name string) error {
		count++
		if count > gitStorageLimit {
			return fmt.Errorf("directory entry limit")
		}
		if name == "" {
			return fmt.Errorf("invalid empty storage name")
		}
		for i := 0; i < len(name); i++ {
			if name[i] < 0x21 || name[i] > 0x7e {
				return fmt.Errorf("invalid storage name %q", name)
			}
		}
		return visit(name)
	})
	if err != nil {
		return fmt.Errorf("walk %q: %w", path, err)
	}
	return nil
}

func inspectGitStore(store string, fs gitStorageFS, owner uint32) (tip string, snapshot string, err error) {
	type observation struct{ path, kind, value string }
	var seen []observation
	observe := func(path, kind string) error {
		if len(seen) >= gitStorageLimit {
			return fmt.Errorf("storage entry limit")
		}
		stat, err := exact(fs, path, kind, owner)
		if err != nil {
			return err
		}
		seen = append(seen, observation{path, kind, stamp(stat)})
		return nil
	}
	walk := func(path string, visit func(name, child string) error) error {
		if err := observe(path, "directory"); err != nil {
			return err
		}
		return gitStorageWalk(fs, path, func(name string) error {
			return visit(name, filepath.Join(path, name))
		})
	}
	root := make(map[string]bool)
	err = walk(store, func(name, path string) error {
		root[name] = true
		switch name {
		case "HEAD", "config", "description", "packed-refs":
			return observe(path, "file")
		case "hooks", "info", "remotes", "branches":
			count := 0
			return walk(path, func(_, _ string) error {
				count++
				if !legacyOkay("directory", count) {
					return fmt.Errorf("occupied legacy directory %q", path)
				}
				return nil
			})
		case "refs":
			return walk(path, func(namespace, dir string) error {
				if namespace != "heads" && namespace != "tags" {
					return fmt.Errorf("unsupported ref namespace %q", namespace)
				}
				return walk(dir, func(leaf, file string) error {
					if namespace != "heads" || leaf != "main" {
						return fmt.Errorf("unexpected ref %q", file)
					}
					if err := observe(file, "file"); err != nil {
						return err
					}
					data, err := smallFile(fs, file, 41, owner)
					if err != nil {
						return err
					}
					if len(data) != 41 || data[40] != '\n' {
						return fmt.Errorf("invalid loose ref framing: %q", file)
					}
					id := string(data[:40])
					if err := oid(id); err != nil {
						return fmt.Errorf("invalid loose ref %q: %w", file, err)
					}
					tip = id
					return nil
				})
			})
		case "objects":
			return walk(path, func(bucket, dir string) error {
				if !bucketName(bucket) {
					return fmt.Errorf("unexpected object bucket %q", bucket)
				}
				return walk(dir, func(leaf, file string) error {
					if !memberName(bucket, leaf) {
						return fmt.Errorf("unexpected object member %q", file)
					}
					return observe(file, "file")
				})
			})
		default:
			return fmt.Errorf("unexpected repository entry %q", name)
		}
	})
	if err != nil {
		return "", "", err
	}
	for _, name := range []string{"HEAD", "config", "objects", "refs"} {
		if !root[name] {
			return "", "", fmt.Errorf("missing required repository entry %q", name)
		}
	}
	head, err := smallFile(fs, filepath.Join(store, "HEAD"), 64, owner)
	if err != nil {
		return "", "", err
	}
	if string(head) != gitStorageHEAD {
		return "", "", fmt.Errorf("HEAD must point directly to main")
	}
	if root["packed-refs"] {
		data, err := smallFile(fs, filepath.Join(store, "packed-refs"), 512, owner)
		if err != nil {
			return "", "", err
		}
		packed, err := packedRefs(data)
		if err != nil {
			return "", "", fmt.Errorf("invalid packed refs: %w", err)
		}
		if tip == "" {
			tip = packed
		}
	}
	sort.Slice(seen, func(i, j int) bool { return seen[i].path < seen[j].path })
	hash := sha256.New()
	for _, item := range seen {
		stat, err := exact(fs, item.path, item.kind, owner)
		if err != nil {
			return "", "", err
		}
		if stamp(stat) != item.value {
			return "", "", fmt.Errorf("repository changed during storage scan: %q", item.path)
		}
		io.WriteString(hash, item.path+"\x00"+item.value+"\x00")
	}
	if tip == "" {
		return "", "", fmt.Errorf("missing main tip")
	}
	return tip, fmt.Sprintf("%x", hash.Sum(nil)), nil
}

const (
	stRoot  = "/store"
	stUID   = 42
	stMain  = "refs/heads/main"
	stLoose = "0123456789abcdef0123456789abcdef012345"
	stTip   = stLoose + "67"
	stPack  = "abcdef0123456789abcdef0123456789abcdef01"
)

type stNode struct {
	gitStorageStat
	data  string
	names []string
	stats int
}

type stFS struct {
	nodes                 map[string]*stNode
	order                 []string
	alias, mutate         string
	aliasAt               int
	resolve, opens, flags int
	handle                stFile
}

func (f *stFS) Lstat(path string) (gitStorageStat, error) {
	n := f.nodes[path]
	if n == nil {
		return gitStorageStat{}, os.ErrNotExist
	}
	if f.order != nil {
		f.order = append(f.order, path)
	}
	n.stats++
	s := n.gitStorageStat
	if path == f.mutate && n.stats == 2 {
		s.ctime++
	}
	return s, nil
}

func (f *stFS) PhysicalPath(path string) (string, error) {
	f.resolve++
	if path == f.alias && (f.aliasAt == 0 || f.nodes[path].stats == f.aliasAt) {
		return path + ".alias", nil
	}
	return path, nil
}

func (f *stFS) ReadDir(path string, visit func(string) error) error {
	for _, name := range f.nodes[path].names {
		if err := visit(name); err != nil {
			return err
		}
	}
	return nil
}

func (f *stFS) Open(path string, flags int) (gitStorageFile, error) {
	f.opens++
	f.flags = flags
	n := f.nodes[path]
	f.handle.meta = n.gitStorageStat
	f.handle.reader.Reset(n.data)
	return &f.handle, nil
}

func stPath(rel string) string { return filepath.Join(stRoot, rel) }

func (f *stFS) put(rel string, dir bool, data string) *stNode {
	path := stPath(rel)
	n := f.nodes[path]
	if n == nil {
		n = &stNode{gitStorageStat: gitStorageStat{
			dev: 7, ino: uint64(len(f.nodes) + 1), uid: stUID, gid: 9, mtime: -11, ctime: 13,
		}}
		f.nodes[path] = n
		if rel != "" {
			p := f.nodes[filepath.Dir(path)]
			p.names = append(p.names, filepath.Base(path))
		}
	}
	n.mode, n.nlink, n.size, n.data = 0o100400, 1, int64(len(data)), data
	if dir {
		n.mode, n.nlink = 0o40700, 2
	}
	return n
}

func stStore() *stFS {
	f := &stFS{nodes: make(map[string]*stNode)}
	f.put("", true, "")
	f.put("HEAD", false, "ref: refs/heads/main\n")
	f.put("config", false, "ignored")
	for _, dir := range []string{"objects", "refs", "refs/heads"} {
		f.put(dir, true, "")
	}
	f.put(stMain, false, stTip+"\n")
	return f
}

func (f *stFS) inspect() (string, string, error) {
	return inspectGitStore(stRoot, f, stUID)
}

func (f *stFS) reject(label, detail string) error {
	_, _, err := f.inspect()
	return gitFixtureReject(label, err, detail)
}

func stSnapshot() error {
	const transcript = "/store\x007:1:16832:42:9:2:0:-11:13\x00" +
		"/store/HEAD\x007:2:33024:42:9:1:21:-11:13\x00" +
		"/store/config\x007:3:33024:42:9:1:7:-11:13\x00" +
		"/store/objects\x007:4:16832:42:9:2:0:-11:13\x00" +
		"/store/refs\x007:5:16832:42:9:2:0:-11:13\x00" +
		"/store/refs/heads\x007:6:16832:42:9:2:0:-11:13\x00" +
		"/store/refs/heads/main\x007:7:33024:42:9:1:41:-11:13\x00"
	want := fmt.Sprintf("%x", sha256.Sum256([]byte(transcript)))
	order := []string{stRoot, stPath("HEAD"), stPath("config"), stPath("objects"),
		stPath("refs"), stPath("refs/heads"), stPath(stMain)}
	for _, names := range [][]string{
		{"HEAD", "config", "objects", "refs"}, {"refs", "objects", "config", "HEAD"},
	} {
		f := stStore()
		f.nodes[stRoot].names, f.order = names, []string{}
		tip, sum, err := f.inspect()
		if err != nil || tip != stTip || sum != want {
			return fmt.Errorf("snapshot for %v: tip=%q hash=%q, want %q: %v", names, tip, sum, want, err)
		}
		if len(f.order) != 18 || !reflect.DeepEqual(f.order[11:], order) {
			return fmt.Errorf("second-pass order: %v", f.order)
		}
	}
	for _, path := range []string{stRoot, stPath("config")} {
		for _, alias := range []bool{false, true} {
			f := stStore()
			detail := "repository changed during storage scan: "
			if alias {
				f.alias, f.aliasAt = path, 2
				detail = "inexact physical path for "
			} else {
				f.mutate = path
			}
			tip, sum, err := f.inspect()
			if tip != "" || sum != "" {
				return fmt.Errorf("results returned after second-pass mutation at %q", path)
			}
			if err := gitFixtureReject("second-pass mutation", err, detail+strconv.Quote(path)); err != nil {
				return err
			}
		}
	}
	return nil
}

func stLayout() error {
	for _, tc := range []struct {
		kind  string
		count int
		want  bool
	}{
		{"absent", 1, true}, {"directory", 0, true}, {"directory", 1, false},
		{"directory", -1, false}, {"other", 0, false},
	} {
		if legacyOkay(tc.kind, tc.count) != tc.want {
			return fmt.Errorf("legacyOkay(%q, %d): want %t", tc.kind, tc.count, tc.want)
		}
	}

	const packed = "packed-refs"
	f := stStore()
	legacy := strings.Fields("hooks info remotes branches")
	for _, dir := range append(legacy, "refs/tags", "objects/info", "objects/ab", "objects/pack") {
		f.put(dir, true, "")
	}
	f.put("description", false, "")
	f.put(packed, false, stPack+" "+stMain+"\n")
	f.put("objects/ab/"+stLoose, false, "")
	p := "objects/pack/pack-"
	for _, ext := range []string{".pack", ".idx", ".rev"} {
		f.put(p+stPack+ext, false, "")
	}
	for i, want := range []string{stTip, stPack, stPack} {
		if tip, _, err := f.inspect(); err != nil || tip != want {
			return fmt.Errorf("optional layout %d: tip=%q want=%q: %v", i, tip, want, err)
		}
		if i < 2 {
			f.nodes[stPath([]string{"refs/heads", "refs"}[i])].names = nil
		}
	}
	for i, name := range f.nodes[stRoot].names[:4] {
		f := stStore()
		root := f.nodes[stRoot]
		root.names = append(root.names[:i], root.names[i+1:]...)
		if err := f.reject("missing "+name, "missing required repository entry"); err != nil {
			return err
		}
	}
	for _, dir := range legacy {
		f := stStore()
		f.put(dir, true, "")
		f.put(dir+"/occupied", false, "")
		if err := f.reject(dir, "occupied legacy directory"); err != nil {
			return err
		}
	}

	const (
		directory = "unsafe directory"
		file      = "unsafe file"
		ref       = "unexpected ref"
		bucket    = "unexpected object bucket"
		member    = "unexpected object member"
		loose     = "objects/ab/"
	)
	for _, tc := range []struct{ path, why string }{
		{"logs/", "unexpected repository entry"}, {"description/", file}, {packed + "/", file},
		{"hooks", directory}, {"refs/notes/", "unsupported ref namespace"},
		{"refs/heads", directory}, {stMain + "/", file}, {"refs/tags", directory},
		{"refs/heads/other", ref}, {"refs/tags/v1", ref}, {"refs/tags/nested/", ref},
		{"objects/AB/", bucket}, {"objects/a/", bucket}, {"objects/gg/", bucket},
		{"objects/ab", directory}, {"objects/info/alternates", member},
		{loose + strings.ToUpper(stLoose), member}, {loose + stLoose[:37], member},
		{loose + stLoose + "6", member}, {loose + stLoose + "/", file},
		{p + stPack + ".promisor", member}, {p + stPack[:39] + ".pack", member},
		{p + strings.ToUpper(stPack) + ".idx", member}, {p + stPack + ".rev/", file},
	} {
		f := stStore()
		path := strings.TrimSuffix(tc.path, "/")
		if parent := filepath.Dir(path); parent != "." && f.nodes[stPath(parent)] == nil {
			f.put(parent, true, "")
		}
		f.put(path, path != tc.path, "")
		if err := f.reject(tc.path, tc.why); err != nil {
			return err
		}
	}
	return nil
}

func stExact() error {
	for _, tc := range []struct{ path, kind string }{
		{stRoot, "directory"}, {stPath("config"), "file"},
	} {
		f := stStore()
		n := f.nodes[tc.path]
		base := n.gitStorageStat
		bad := []gitStorageStat{base, base}
		bad[0].uid++
		bad[1].mode = 0o120400
		for _, bit := range []uint32{0o4000, 0o2000, 0o1000, 0o20, 0o2} {
			s := base
			s.mode |= bit
			bad = append(bad, s)
		}
		if tc.kind == "file" {
			for _, links := range []uint64{0, 2} {
				s := base
				s.nlink = links
				bad = append(bad, s)
			}
		}
		for _, s := range bad {
			n.gitStorageStat = s
			if _, err := exact(f, tc.path, tc.kind, stUID); err == nil || f.resolve != 0 {
				return fmt.Errorf("unsafe %s metadata %+v: resolves=%d: %v", tc.kind, s, f.resolve, err)
			}
		}
	}
	f := stStore()
	f.alias = stPath("config")
	return f.reject("physical alias", "inexact physical path")
}

func stRefs() error {
	const (
		h, p               = "HEAD", "packed-refs"
		head, frame        = "HEAD must point", "invalid loose ref"
		packed, over, miss = "invalid packed refs", "oversized file", "missing main tip"
		line               = "ref: refs/heads/main"
	)
	x := strings.Repeat("x", 513)
	for _, tc := range []struct{ path, data, why string }{
		{h, line, head}, {h, line + "\r\n", head}, {h, line + "\n\n", head},
		{h, "ref: refs/heads/other\n", head}, {h, stTip + "\n", head},
		{h, x[:64], head}, {h, x[:65], over},
		{stMain, stTip, frame + " framing"}, {stMain, stTip + "\r", frame + " framing"},
		{stMain, stTip + "\n\n", over}, {stMain, strings.ToUpper(stTip) + "\n", frame},
		{stMain, strings.Repeat("0", 40) + "\n", frame},
		{p, stPack + " " + stMain, packed}, {p, stPack + " refs/heads/other\n", packed},
		{p, x[:512], packed}, {p, x, over},
	} {
		f := stStore()
		f.put(tc.path, false, tc.data)
		if err := f.reject(fmt.Sprintf("%s %.65q (%d bytes)", tc.path, tc.data, len(tc.data)), tc.why); err != nil {
			return err
		}
	}
	f := stStore()
	f.nodes[stPath("refs/heads")].names = nil
	if err := f.reject("absent tip", miss); err != nil {
		return err
	}
	f.put(p, false, "# pack-refs with: sorted\n")
	return f.reject("header-only packed refs", miss)
}

func stLimits() error {
	f := stStore()
	root := f.nodes[stRoot]
	for _, name := range []string{"", "\x00", "\x1f", "a b", "a\x7f", "\x80", "\xc3\xa9"} {
		root.names = []string{"!~", name, "later"}
		var visited []string
		err := gitStorageWalk(f, stRoot, func(s string) error { visited = append(visited, s); return nil })
		if err == nil || len(visited) != 1 || visited[0] != "!~" {
			return fmt.Errorf("name boundary %q: visited %q: %v", name, visited, err)
		}
	}
	names := make([]string, 100001)
	for i := range names {
		names[i] = strconv.Itoa(i)
	}
	for _, count := range []int{100000, 100001} {
		root.names = names[:count]
		n := 0
		err := gitStorageWalk(f, stRoot, func(string) error { n++; return nil })
		if n != 100000 || (err != nil) != (count == 100001) {
			return fmt.Errorf("directory limit at %d: visited %d: %v", count, n, err)
		}
	}

	f = stStore()
	// Keep the overflow entry last in traversal order.
	f.nodes[stRoot].names = []string{"HEAD", "config", "refs", "objects"}
	f.put("objects/ab", true, "")
	add := func(i int) *stNode { return f.put(fmt.Sprintf("objects/ab/%038x", i), false, "") }
	var last *stNode
	for i := 0; i < 99992; i++ {
		last = add(i)
	}
	if tip, _, err := f.inspect(); err != nil || tip != stTip || last.stats != 2 {
		return fmt.Errorf("100000 observations: tip=%q last lstats=%d: %v", tip, last.stats, err)
	}
	extra := add(99992)
	err := f.reject("100001 observations", "storage entry limit")
	if extra.stats != 0 {
		return fmt.Errorf("100001st observation reached lstat")
	}
	return err
}

type stFile struct {
	meta               gitStorageStat
	reader             strings.Reader
	chunk, stats, read int
	closes             int
	requests, fault    string
}

func (f *stFile) Stat() (gitStorageStat, error) {
	f.stats++
	s := f.meta
	if f.stats == 1 && f.fault == "stat" {
		return s, errors.New("fixture stat failure")
	}
	if f.stats == 1 && f.fault == "before" || f.stats == 2 && f.fault == "after" {
		s.ino++
	}
	return s, nil
}

func (f *stFile) Read(p []byte) (int, error) {
	f.requests += strconv.Itoa(len(p))
	if f.fault == "read" {
		return 0, errors.New("fixture read failure")
	}
	if f.chunk > 0 && len(p) > f.chunk {
		p = p[:f.chunk]
	}
	n, err := f.reader.Read(p)
	f.read += n
	return n, err
}

func (f *stFile) Close() error {
	f.closes++
	if f.fault == "close" {
		return errors.New("fixture close failure")
	}
	return nil
}

func stSmallFile() error {
	const (
		changed = "changed file"
		full    = "abcd"
		flags   = syscall.O_RDONLY | syscall.O_NOFOLLOW | syscall.O_NONBLOCK
	)
	for _, tc := range []struct {
		label, data, req, why           string
		size, chunk, stats, paths, read int
	}{
		{"inclusive", full, "531", "", 4, 2, 2, 2, 4},
		{"empty", "", "5", "", 0, 0, 2, 2, 0},
		{"oversize", "abcde", "", "oversized file", 5, 0, 0, 1, 0},
		{"short", "ab", "53", changed, 3, 0, 1, 1, 2},
		{"long", "abc", "52", changed, 2, 0, 1, 1, 3},
		{"bounded", "abcdefghij", "52", changed, 4, 3, 1, 1, 5},
		{"before", full, "", changed, 4, 0, 1, 1, 0},
		{"after", full, "51", changed, 4, 0, 2, 1, 4},
		{"path", full, "51", changed, 4, 0, 2, 2, 4},
		{"initial alias", full, "", "inexact physical path", 4, 0, 0, 1, 0},
		{"final alias", full, "51", "inexact physical path", 4, 0, 2, 2, 4},
		{"stat", full, "", "fixture stat failure", 4, 0, 1, 1, 0},
		{"read", full, "5", "fixture read failure", 4, 0, 1, 1, 0},
		{"close", full, "51", "fixture close failure", 4, 0, 2, 2, 4},
	} {
		f := stStore()
		path := stPath("config")
		n, h := f.put("config", false, tc.data), &f.handle
		n.size, h.chunk, h.fault = int64(tc.size), tc.chunk, tc.label
		switch tc.label {
		case "path":
			f.mutate = path
		case "initial alias", "final alias":
			f.alias, f.aliasAt = path, tc.paths
		}
		data, err := smallFile(f, path, 4, stUID)
		if tc.why == "" {
			if err != nil || string(data) != tc.data {
				return fmt.Errorf("%s: data=%q: %v", tc.label, data, err)
			}
		} else {
			if data != nil {
				return fmt.Errorf("%s: returned rejected data %q", tc.label, data)
			}
			if err := gitFixtureReject(tc.label, err, tc.why); err != nil {
				return err
			}
		}
		opens := 0
		if tc.stats > 0 {
			opens = 1
		}
		if f.opens != opens || h.closes != opens || opens > 0 && f.flags != flags {
			return fmt.Errorf("%s: opens=%d closes=%d flags=%#x", tc.label, f.opens, h.closes, f.flags)
		}
		if n.stats != tc.paths || f.resolve != tc.paths || h.stats != tc.stats || h.read != tc.read || h.requests != tc.req {
			return fmt.Errorf("%s: lstat=%d resolve=%d fstat=%d bytes=%d requests=%q",
				tc.label, n.stats, f.resolve, h.stats, h.read, h.requests)
		}
	}
	return nil
}

func goGitStorageFixture() error {
	for _, test := range []func() error{stSnapshot, stLayout, stExact, stRefs, stLimits, stSmallFile} {
		if err := test(); err != nil {
			return err
		}
	}
	return nil
}
