package main

import (
	"crypto/sha1"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"unsafe"
)

func gitLandIndexPath(store, indexPath string) error {
	store = filepath.Clean(store)
	base := filepath.Base(indexPath)
	allowed := func(b byte) bool { return gitPinAlnum(b) || b == '_' }
	if !filepath.IsAbs(indexPath) || filepath.Clean(indexPath) != indexPath ||
		indexPath == store || strings.HasPrefix(indexPath, strings.TrimSuffix(store, "/")+"/") ||
		strings.ContainsAny(indexPath, "\x00\r\n") || base == "" || !allowed(base[0]) {
		return fmt.Errorf("unsafe index path %q", indexPath)
	}
	for i := 1; i < len(base); i++ {
		if b := base[i]; !allowed(b) && b != '.' && b != '-' {
			return fmt.Errorf("unsafe index path %q", indexPath)
		}
	}
	return nil
}

func gitLandIndexCreate() (flags int, mode os.FileMode, data []byte) {
	data = make([]byte, 32)
	copy(data, "DIRC")
	binary.BigEndian.PutUint32(data[4:8], 2)
	sum := sha1.Sum(data[:12])
	copy(data[12:], sum[:])
	return os.O_WRONLY | os.O_CREATE | os.O_EXCL, 0600, data
}

func gitLandScratchOkay(initial, current gitStorageStat) bool {
	mode := gitLandField(reflect.ValueOf(current), "mode")
	return gitPinIdentity(initial) == gitPinIdentity(current) && gitPinNumber(mode)&0077 == 0
}

func gitLandAnswer(data []byte) (string, error) {
	if len(data) != 41 || data[40] != '\n' {
		return "", errors.New("invalid object ID response framing")
	}
	id := string(data[:40])
	if err := oid(id); err != nil {
		return "", fmt.Errorf("invalid object ID response: %w", err)
	}
	return id, nil
}

func gitLandCommandOptions(store string, args []string, stdin []byte, indexPath string) CommandOptions {
	o := gitPinCommandOptions(store, false, args, stdin)
	if indexPath != "" {
		env := gitPinOptionFields(&o)[2]
		if env.Kind() == reflect.Map {
			env.SetMapIndex(reflect.ValueOf("GIT_INDEX_FILE"), reflect.ValueOf(indexPath))
		} else {
			env.Set(reflect.Append(env, reflect.ValueOf("GIT_INDEX_FILE="+indexPath)))
		}
	}
	return o
}

func (p *pinnedGit) landWriteID(args []string, stdin []byte) (string, error) {
	out, err := p.git(false, args, stdin)
	if err != nil {
		return "", err
	}
	return gitLandAnswer(out)
}

type gitLandIndexFS interface {
	gitStorageFS
	createIndex(string, int, os.FileMode) (io.WriteCloser, error)
	unlinkIndex(string) error
}

func (osGitStorageFS) createIndex(path string, flags int, mode os.FileMode) (io.WriteCloser, error) {
	return os.OpenFile(path, flags, mode)
}

func (osGitStorageFS) unlinkIndex(path string) error {
	return os.Remove(path)
}

type gitLandIndex struct {
	fs           gitLandIndexFS
	parent, path string
	owner        uint32
	initial      gitStorageStat
	file         io.WriteCloser
	data         []byte
}

func gitLandOpenIndex(store, path string, fs gitStorageFS, owner uint32) (*gitLandIndex, error) {
	if err := gitLandIndexPath(store, path); err != nil {
		return nil, err
	}
	writable, ok := fs.(gitLandIndexFS)
	if !ok {
		return nil, errors.New("index filesystem does not support writes")
	}
	parent := filepath.Dir(path)
	initial, err := exact(fs, parent, "directory", owner)
	if err != nil {
		return nil, fmt.Errorf("index parent: %w", err)
	}
	if !gitLandScratchOkay(initial, initial) {
		return nil, errors.New("index requires a private directory")
	}
	if _, err := fs.Lstat(path + ".lock"); err == nil {
		return nil, errors.New("index lock is occupied")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("inspect index lock: %w", err)
	}
	flags, mode, data := gitLandIndexCreate()
	file, err := writable.createIndex(path, flags, mode)
	if err != nil {
		return nil, fmt.Errorf("create index: %w", err)
	}
	return &gitLandIndex{writable, parent, path, owner, initial, file, data}, nil
}

func (i *gitLandIndex) initialize() error {
	n, err := i.file.Write(i.data)
	if err == nil && n != len(i.data) {
		err = io.ErrShortWrite
	}
	return errors.Join(err, i.file.Close())
}

func (i *gitLandIndex) check() error {
	current, err := exact(i.fs, i.parent, "directory", i.owner)
	if err != nil {
		return fmt.Errorf("index parent: %w", err)
	}
	if !gitLandScratchOkay(i.initial, current) {
		return errors.New("index directory changed")
	}
	if _, err := exact(i.fs, i.path, "file", i.owner); err != nil {
		return fmt.Errorf("inspect index: %w", err)
	}
	return nil
}

func (i *gitLandIndex) cleanup() error {
	if err := i.check(); err != nil {
		return err
	}
	return i.fs.unlinkIndex(i.path)
}

func (p *pinnedGit) landIndexCommand(index *gitLandIndex, args []string, stdin []byte) ([]byte, error) {
	if err := index.check(); err != nil {
		return nil, err
	}
	store, _, _ := p.landStorage()
	v := reflect.ValueOf(p).Elem()
	t := reflect.TypeOf((func(CommandOptions) (CommandResult, error))(nil))
	for n := 0; n < v.NumField(); n++ {
		if v.Field(n).Type() == t {
			run := gitLandRead(v.Field(n)).(func(CommandOptions) (CommandResult, error))
			result, err := run(gitLandCommandOptions(store, args, stdin, index.path))
			if err != nil {
				return nil, err
			}
			return gitPinCapture(result, 8<<20, args[0])
		}
	}
	return nil, errors.New("pin has no command runner")
}

// The read-side pin is outside this goal's editable files. Keep its write
// registrations in a sidecar, keyed by identity and reclaimed with the pin.
var gitLandStates sync.Map

func (p *pinnedGit) landState(create bool) *gitLandState {
	key := uintptr(unsafe.Pointer(p))
	if value, ok := gitLandStates.Load(key); ok {
		return value.(*gitLandState)
	}
	if !create {
		return nil
	}
	state := &gitLandState{make(map[string][]string), make(map[string]string)}
	gitLandStates.Store(key, state)
	runtime.SetFinalizer(p, func(dead *pinnedGit) {
		gitLandStates.Delete(uintptr(unsafe.Pointer(dead)))
	})
	return state
}

func gitLandField(v reflect.Value, names ...string) reflect.Value {
	for _, name := range names {
		for i := 0; i < v.NumField(); i++ {
			if strings.EqualFold(v.Type().Field(i).Name, name) {
				return v.Field(i)
			}
		}
	}
	return reflect.Value{}
}

func gitLandRead(v reflect.Value) any {
	return reflect.NewAt(v.Type(), unsafe.Pointer(v.UnsafeAddr())).Elem().Interface()
}

func (p *pinnedGit) landEnd() {
	v := reflect.ValueOf(p).Elem()
	for i := 0; i < v.NumField(); i++ {
		if v.Field(i).Type() == reflect.TypeOf(atomic.Bool{}) {
			f := v.Field(i)
			(*atomic.Bool)(unsafe.Pointer(f.UnsafeAddr())).Store(false)
			return
		}
	}
	if f := gitLandField(v, "busy", "active", "inTransaction"); f.Kind() == reflect.Bool {
		*(*bool)(unsafe.Pointer(f.UnsafeAddr())) = false
		return
	}
	for i := 0; i < v.NumField(); i++ {
		if v.Field(i).Type() == reflect.TypeOf(sync.Mutex{}) {
			f := v.Field(i)
			(*sync.Mutex)(unsafe.Pointer(f.UnsafeAddr())).Unlock()
			return
		}
	}
	panic("pinned transaction has no exclusion field")
}

func (p *pinnedGit) landStorage() (string, gitStorageFS, uint32) {
	v := reflect.ValueOf(p).Elem()
	store := gitLandField(v, "store", "storePath", "path", "dir").String()
	owner := gitLandField(v, "owner", "uid")
	if !owner.IsValid() {
		for i := 0; i < v.NumField(); i++ {
			if v.Field(i).Kind() == reflect.Uint32 {
				owner = v.Field(i)
				break
			}
		}
	}
	t := reflect.TypeOf((*gitStorageFS)(nil)).Elem()
	for i := 0; i < v.NumField(); i++ {
		if v.Field(i).Type().Implements(t) {
			return store, gitLandRead(v.Field(i)).(gitStorageFS), uint32(gitPinNumber(owner))
		}
	}
	panic("pin has no storage filesystem")
}

func (p *pinnedGit) landIDs() (string, string) {
	v := reflect.ValueOf(p).Elem()
	commit := gitLandField(v, "commit", "commitID", "pinnedCommit", "tip", "head").String()
	tree := gitLandField(v, "tree", "treeID", "pinnedTree", "rootTree").String()
	if oid(commit) == nil && oid(tree) == nil {
		return commit, tree
	}
	for i := 0; i < v.NumField(); i++ {
		f := v.Field(i)
		if f.Kind() != reflect.String || oid(f.String()) != nil {
			continue
		}
		if oid(commit) != nil && f.String() != tree {
			commit = f.String()
		} else if oid(tree) != nil && f.String() != commit {
			tree = f.String()
		}
	}
	return commit, tree
}

func (p *pinnedGit) landPinnedTree() (string, error) {
	commit, tree := p.landIDs()
	if oid(tree) == nil {
		return tree, nil
	}
	// A read-side pin can keep the commit and file lookup without the root ID.
	body, err := p.verified("commit", commit)
	if err != nil {
		return "", err
	}
	tree, _, _, err = commitBody(body)
	return tree, err
}

func gitLandEntryOf(v reflect.Value) gitLandEntry {
	if v.Kind() == reflect.Pointer {
		v = v.Elem()
	}
	return gitLandEntry{
		gitLandField(v, "mode").String(),
		gitLandField(v, "id", "oid", "hash", "objectID").String(),
	}
}

func gitLandCollectEntries(v reflect.Value, out map[string]gitLandEntry) {
	entry := reflect.TypeOf(gitTreeEntry{})
	switch v.Kind() {
	case reflect.Map:
		if v.Type().Key().Kind() != reflect.String {
			return
		}
		t := v.Type().Elem()
		if t != entry && t != reflect.PointerTo(entry) {
			return
		}
		iter := v.MapRange()
		for iter.Next() {
			out[iter.Key().String()] = gitLandEntryOf(iter.Value())
		}
	case reflect.Slice:
		t := v.Type().Elem()
		if t != entry && t != reflect.PointerTo(entry) {
			return
		}
		for i := 0; i < v.Len(); i++ {
			item := v.Index(i)
			if item.Kind() == reflect.Pointer {
				item = item.Elem()
			}
			path := gitLandField(item, "path", "name").String()
			out[path] = gitLandEntryOf(item)
		}
	case reflect.Struct:
		if v.Type() == reflect.TypeOf((*gitTree)(nil)).Elem() {
			for i := 0; i < v.NumField(); i++ {
				gitLandCollectEntries(v.Field(i), out)
			}
		}
	}
}

func gitLandEntries(tree gitTree) map[string]gitLandEntry {
	entries := make(map[string]gitLandEntry)
	gitLandCollectEntries(reflect.ValueOf(tree), entries)
	return entries
}

func (p *pinnedGit) landPinnedPaths() map[string]gitLandEntry {
	out := make(map[string]gitLandEntry)
	v := reflect.ValueOf(p).Elem()
	for i := 0; i < v.NumField(); i++ {
		gitLandCollectEntries(v.Field(i), out)
	}
	for i := 0; i < v.NumField(); i++ {
		f := v.Field(i)
		switch {
		case f.Kind() == reflect.Slice && f.Type().Elem().Kind() == reflect.String:
			for j := 0; j < f.Len(); j++ {
				path := f.Index(j).String()
				if _, exists := out[path]; !exists {
					out[path] = gitLandEntry{mode: "100644"}
				}
			}
		case f.Kind() == reflect.Map && f.Type().Key().Kind() == reflect.String && f.Type().Elem().Kind() == reflect.String:
			it := f.MapRange()
			for it.Next() {
				path := it.Key().String()
				if _, exists := out[path]; !exists {
					out[path] = gitLandEntry{mode: "100644", id: it.Value().String()}
				}
			}
		}
	}
	return out
}
