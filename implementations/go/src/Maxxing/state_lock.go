package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const reservationLedger = "openai-reservations"

var (
	candidateStateName  = regexp.MustCompile(`^candidate-[0-9a-f]{32}$`)
	temporaryLedgerName = regexp.MustCompile(`^(?:\.(?:openai-)?reservations-[0-9a-f]{32}|reservation-[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12})$`)
)

type queueState struct {
	mu       sync.Mutex
	path     string
	root     *os.Root
	lock     *os.File
	attempts map[*queueAttempt]struct{}
}

func withQueueState(path string, run func(*queueState) error) (err error) {
	if runtime.GOOS != "darwin" {
		return errors.New("Go queue storage is supported only on macOS")
	}
	if err := checkStatePath(path); err != nil {
		return err
	}
	parentPath := filepath.Dir(path)
	expectedParent, err := os.Lstat(parentPath)
	if err != nil {
		return err
	}
	parent, err := os.OpenRoot(parentPath)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, parent.Close()) }()
	actualParent, err := parent.Stat(".")
	if err != nil || !expectedParent.IsDir() || !os.SameFile(expectedParent, actualParent) {
		return errors.New("state parent changed before it could be pinned")
	}
	parentDir, err := parent.Open(".")
	if err != nil {
		return err
	}
	pathErr := confirmHeldFilePath(parentDir, parentPath)
	if err := errors.Join(pathErr, parentDir.Close()); err != nil {
		return err
	}
	root, _, err := openPrivateRoot(parent, filepath.Base(path), true)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, root.Close()) }()
	if err := checkDedicatedState(root); err != nil {
		return err
	}
	if err := confirmStateDirectory(root, path); err != nil {
		return err
	}
	lock, err := openStateFile(root, "queue.lock", os.O_RDWR|os.O_CREATE)
	if err != nil {
		return err
	}
	state := &queueState{path: path, root: root, lock: lock, attempts: make(map[*queueAttempt]struct{})}
	defer func() {
		state.mu.Lock()
		defer state.mu.Unlock()
		for attempt := range state.attempts {
			err = errors.Join(err, attempt.closeLocked())
		}
		state.lock = nil
		err = errors.Join(err, lock.Close())
	}()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return fmt.Errorf("lock queue: %w", err)
	}
	if err := checkDedicatedState(root); err != nil {
		return err
	}
	// Admission scans the directory. Confirm the held lock after that scan so
	// the callback starts only with the canonical lock still pinned.
	if err := state.confirm(); err != nil {
		return err
	}
	callbackErr := run(state)
	state.mu.Lock()
	defer state.mu.Unlock()
	return errors.Join(callbackErr, state.confirm())
}

func checkDedicatedState(root *os.Root) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	for {
		names, err := dir.Readdirnames(128)
		for _, name := range names {
			mode, allowed := stateEntryMode(name)
			if !allowed {
				return fmt.Errorf("unrecognized entry in queue state: %q", name)
			}
			info, err := root.Lstat(name)
			if err != nil {
				return err
			}
			if err := confirmStateEntry(root, name, info, mode, mode.IsDir()); err != nil {
				return err
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func stateEntryMode(name string) (os.FileMode, bool) {
	// Recognize the shared private layout and temporary entries left after a crash.
	if name == "evidence" || candidateStateName.MatchString(name) {
		return os.ModeDir | 0700, true
	}
	if name == "queue.lock" || name == reservationLedger ||
		name == "routing.jsonl" || temporaryLedgerName.MatchString(name) {
		return 0600, true
	}
	return 0, false
}

func (s *queueState) confirm() error {
	if s.lock == nil {
		return errors.New("queue state is closed")
	}
	if err := confirmStateDirectory(s.root, s.path); err != nil {
		return err
	}
	return checkPrivateHandle(s.lock, filepath.Join(s.path, "queue.lock"), 0600, false)
}

func confirmStateDirectory(root *os.Root, path string) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := checkStatePath(path); err != nil {
		return err
	}
	return checkPrivateHandle(dir, path, os.ModeDir|0700, true)
}

// Darwin fcntl(F_GETPATH) takes a MAXPATHLEN-sized output buffer. Observing
// the held descriptor avoids a case-insensitive lookup of the expected path.
func confirmHeldFilePath(file *os.File, expected string) error {
	const darwinFGetPath = 50
	var path [1024]byte
	conn, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var errno syscall.Errno
	if err := conn.Control(func(fd uintptr) {
		_, _, errno = syscall.Syscall(syscall.SYS_FCNTL, fd, darwinFGetPath, uintptr(unsafe.Pointer(&path[0])))
	}); err != nil {
		return err
	}
	if errno != 0 {
		return errno
	}
	end := bytes.IndexByte(path[:], 0)
	if end <= 0 || string(path[:end]) != expected {
		return fmt.Errorf("held file no longer has the canonical path: %q", expected)
	}
	return nil
}

func checkStatePath(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || path == string(filepath.Separator) {
		return fmt.Errorf("state path must be a dedicated canonical absolute path: %q", path)
	}
	for current := filepath.Dir(path); ; current = filepath.Dir(current) {
		info, err := os.Lstat(current)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return fmt.Errorf("state ancestor is not a real directory: %q", current)
		}
		parent := filepath.Dir(current)
		if parent == current {
			break
		}
	}
	return nil
}

func checkPrivateHandle(file *os.File, path string, mode os.FileMode, dir bool) error {
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if err := checkPrivateMetadata(info, mode, dir); err != nil {
		return err
	}
	if err := checkDarwinStateACL(file); err != nil {
		return err
	}
	current, err := file.Stat()
	if err != nil {
		return err
	}
	if err := checkPrivateMetadata(current, mode, dir); err != nil {
		return err
	}
	if err := confirmNamedStateEntry(path, current, mode, dir); err != nil {
		return err
	}
	// Case-insensitive lookup can return the same inode under the wrong name.
	// F_GETPATH on the held descriptor also checks the exact spelling.
	return confirmHeldFilePath(file, path)
}

func checkPrivateMetadata(info os.FileInfo, mode os.FileMode, dir bool) error {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) || info.Mode() != mode || (!dir && stat.Nlink != 1) {
		return fmt.Errorf("unsafe state entry: %q", info.Name())
	}
	return nil
}

func confirmNamedStateEntry(path string, expected os.FileInfo, mode os.FileMode, dir bool) error {
	named, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !os.SameFile(named, expected) {
		return fmt.Errorf("state path changed: %q", path)
	}
	return checkPrivateMetadata(named, mode, dir)
}

func checkDarwinStateACL(file *os.File) error {
	// Darwin fgetattrlist with ATTR_CMN_EXTENDED_SECURITY. The returned
	// variable-length attribute contains a kauth_filesec record.
	const darwinFGetAttrList = 228
	const attrCommonExtendedSecurity = 0x00400000
	const reportFullSize = 4
	attributes := struct {
		count, reserved                       uint16
		common, volume, directory, file, fork uint32
	}{count: 5, common: attrCommonExtendedSecurity}
	var result [4096]byte
	conn, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var errno syscall.Errno
	if err := conn.Control(func(fd uintptr) {
		_, _, errno = syscall.Syscall6(darwinFGetAttrList, fd,
			uintptr(unsafe.Pointer(&attributes)), uintptr(unsafe.Pointer(&result[0])),
			uintptr(len(result)), reportFullSize, 0)
	}); err != nil {
		return err
	}
	if errno != 0 {
		return errno
	}
	size := binary.NativeEndian.Uint32(result[:4])
	if size > uint32(len(result)) || !privateStateACL(result[:size]) {
		return errors.New("cannot confirm a private ACL on the open state entry")
	}
	return nil
}

func privateStateACL(data []byte) bool {
	const attrHeaderSize = 12
	const fileSecurityHeaderSize = 44
	const fileSecurityMagic = 0x012cc16d
	const aceSize = 24
	const maxEntries = 128
	const noACL = ^uint32(0)
	const kindMask = 0xf
	const denyKind = 2
	if len(data) < attrHeaderSize || binary.NativeEndian.Uint32(data[:4]) != uint32(len(data)) ||
		binary.NativeEndian.Uint32(data[4:8]) != 8 {
		return false
	}
	size := binary.NativeEndian.Uint32(data[8:12])
	payload := data[attrHeaderSize:]
	if size != uint32(len(payload)) {
		return false
	}
	if size == 0 {
		return true
	}
	if size < fileSecurityHeaderSize || binary.NativeEndian.Uint32(payload[:4]) != fileSecurityMagic {
		return false
	}
	count := binary.NativeEndian.Uint32(payload[36:40])
	if count == noACL {
		return size == fileSecurityHeaderSize
	}
	if count > maxEntries || size != fileSecurityHeaderSize+count*aceSize {
		return false
	}
	entries := payload[fileSecurityHeaderSize:]
	for len(entries) != 0 {
		if binary.NativeEndian.Uint32(entries[16:20])&kindMask != denyKind {
			return false
		}
		entries = entries[aceSize:]
	}
	return true
}

// Exact lookup is anchored to the original parent. macOS lookup can
// otherwise find an alias even when the expected spelling is absent.
func exactRootEntry(root *os.Root, name string) (os.FileInfo, error) {
	dir, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	for {
		names, err := dir.Readdirnames(128)
		for _, entry := range names {
			if entry == name {
				return root.Lstat(name)
			}
		}
		if err == io.EOF {
			// A missing entry can be created. An alias must fail closed.
			if _, err := root.Lstat(name); err != nil {
				return nil, err
			}
			return nil, fmt.Errorf("noncanonical state entry: %q", name)
		}
		if err != nil {
			return nil, err
		}
	}
}

func confirmStateEntry(root *os.Root, name string, expected os.FileInfo, mode os.FileMode, dir bool) error {
	// Inspect the named entry directly. The held descriptor later confirms
	// exact spelling, so callers scanning the directory need no second scan.
	actual, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !os.SameFile(actual, expected) {
		return fmt.Errorf("state entry changed: %q", name)
	}
	if err := checkPrivateMetadata(actual, mode, dir); err != nil {
		return err
	}
	file, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(opened, expected) {
		return fmt.Errorf("state entry changed during open: %q", name)
	}
	return checkPrivateHandle(file, filepath.Join(root.Name(), name), mode, dir)
}

func syncStateRoot(root *os.Root) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}

func openPrivateRoot(parent *os.Root, name string, create bool) (*os.Root, os.FileInfo, error) {
	info, err := exactRootEntry(parent, name)
	if create && os.IsNotExist(err) {
		if err := parent.Mkdir(name, 0700); err != nil && !os.IsExist(err) {
			return nil, nil, err
		}
		if err := syncStateRoot(parent); err != nil {
			return nil, nil, err
		}
		info, err = exactRootEntry(parent, name)
	}
	if err != nil {
		return nil, nil, err
	}
	path := filepath.Join(parent.Name(), name)
	if err := checkPrivateMetadata(info, os.ModeDir|0700, true); err != nil {
		return nil, nil, err
	}
	root, err := parent.OpenRoot(name)
	if err != nil {
		return nil, nil, err
	}
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		return nil, nil, errors.Join(errors.New("state directory changed during open"), root.Close())
	}
	if err := confirmStateDirectory(root, path); err != nil {
		return nil, nil, errors.Join(err, root.Close())
	}
	return root, opened, nil
}

func openStateFile(root *os.Root, name string, flags int) (*os.File, error) {
	path := filepath.Join(root.Name(), name)
	info, err := exactRootEntry(root, name)
	if err == nil {
		if err := checkPrivateMetadata(info, 0600, false); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) || flags&os.O_CREATE == 0 {
		return nil, err
	}
	f, err := root.OpenFile(name, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
	if err != nil {
		return nil, err
	}
	opened, err := f.Stat()
	if err == nil {
		err = checkPrivateHandle(f, path, 0600, false)
	}
	if err == nil && info != nil && !os.SameFile(info, opened) {
		err = errors.New("state file changed during open")
	}
	if err == nil {
		named, inspect := exactRootEntry(root, name)
		if inspect != nil || !os.SameFile(named, opened) {
			err = errors.New("state file name no longer identifies the open file")
		}
	}
	if err != nil {
		return nil, errors.Join(err, f.Close())
	}
	return f, nil
}

func goStateLockFixture() error {
	for _, name := range []string{"queue.lock", reservationLedger, "routing.jsonl",
		".reservations-0123456789abcdef0123456789abcdef",
		".openai-reservations-0123456789abcdef0123456789abcdef",
		"reservation-01234567-89AB-CDEF-0123-456789ABCDEF"} {
		if mode, ok := stateEntryMode(name); !ok || mode != 0600 {
			return fmt.Errorf("expected private state file: %q", name)
		}
	}
	for _, name := range []string{"evidence", "candidate-0123456789abcdef0123456789abcdef"} {
		if mode, ok := stateEntryMode(name); !ok || mode != os.ModeDir|0700 {
			return fmt.Errorf("expected private state directory: %q", name)
		}
	}
	for _, name := range []string{"notes.txt", "QUEUE.LOCK", "openAI-reservations", "candidate-unknown"} {
		if _, ok := stateEntryMode(name); ok {
			return fmt.Errorf("recognized unrelated state entry: %q", name)
		}
	}
	aclRecord := func(flags ...uint32) []byte {
		size := 0
		if len(flags) != 0 {
			size = 44 + len(flags)*24
		}
		data := make([]byte, 12+size)
		binary.NativeEndian.PutUint32(data[:4], uint32(len(data)))
		binary.NativeEndian.PutUint32(data[4:8], 8)
		binary.NativeEndian.PutUint32(data[8:12], uint32(size))
		if size > 0 {
			binary.NativeEndian.PutUint32(data[12:16], 0x012cc16d)
			binary.NativeEndian.PutUint32(data[48:52], uint32(len(flags)))
			for i, value := range flags {
				start := 72 + i*24
				binary.NativeEndian.PutUint32(data[start:start+4], value)
			}
		}
		return data
	}
	if !privateStateACL(aclRecord()) || !privateStateACL(aclRecord(2, 2|1<<4)) ||
		privateStateACL(aclRecord(2, 1)) || privateStateACL(aclRecord(0)) ||
		privateStateACL(aclRecord(2)[:60]) {
		return errors.New("unexpected private state ACL result")
	}
	return nil
}
