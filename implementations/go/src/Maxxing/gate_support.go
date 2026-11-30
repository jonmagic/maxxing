package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"time"
)

type gateFileInfo struct {
	mode  uint32
	uid   int
	gid   uint32
	dev   uint64
	links uint64
	size  int64
}

type gateReadFile interface {
	io.ReadCloser
	info() (gateFileInfo, error)
}

type gateFS struct {
	cwd     func() (string, error)
	resolve func(string) (string, error)
	info    func(string) (gateFileInfo, error)
	stat    func(string) (gateFileInfo, error)
	names   func(string) ([]string, error)
	open    func(string, int, fs.FileMode) (gateReadFile, error)
	write   func(string, int, fs.FileMode, []byte) error
	temp    func(string, string) (string, error)
	mkdir   func(string, fs.FileMode) error
	chmod   func(string, fs.FileMode) error
	unlink  func(string) error
	rmdir   func(string) error
}

type gateOSFile struct{ *os.File }

func gateFileMetadata(info fs.FileInfo, err error) (gateFileInfo, error) {
	if err != nil {
		return gateFileInfo{}, err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return gateFileInfo{}, fmt.Errorf("missing POSIX metadata for %q", info.Name())
	}
	return gateFileInfo{
		mode: uint32(stat.Mode), uid: int(stat.Uid), gid: stat.Gid,
		dev: uint64(stat.Dev), links: uint64(stat.Nlink), size: info.Size(),
	}, nil
}

func (f gateOSFile) info() (gateFileInfo, error) {
	return gateFileMetadata(f.Stat())
}

func (fs gateFS) pinInfo(path string) (gatePathInfo, error) {
	info, err := fs.info(path)
	kind := info.mode & syscall.S_IFMT
	regular, directory := kind == syscall.S_IFREG, kind == syscall.S_IFDIR
	return gatePathInfo{regular, directory, info.uid, int(info.gid), info.mode}, err
}

func systemGateIdentity() (int, int, []int, error) {
	groups, err := os.Getgroups()
	return os.Getuid(), os.Geteuid(), groups, err
}

func systemGateFS() gateFS {
	return gateFS{
		cwd:     os.Getwd,
		resolve: filepath.EvalSymlinks,
		info:    func(path string) (gateFileInfo, error) { return gateFileMetadata(os.Lstat(path)) },
		stat:    func(path string) (gateFileInfo, error) { return gateFileMetadata(os.Stat(path)) },
		names: func(path string) ([]string, error) {
			entries, err := os.ReadDir(path)
			if err != nil {
				return nil, err
			}
			names := make([]string, len(entries))
			for i, entry := range entries {
				names[i] = entry.Name()
			}
			return names, nil
		},
		open: func(path string, flags int, mode fs.FileMode) (gateReadFile, error) {
			file, err := os.OpenFile(path, flags, mode)
			if err != nil {
				return nil, err
			}
			return gateOSFile{file}, nil
		},
		write: func(path string, flags int, mode fs.FileMode, data []byte) error {
			file, err := os.OpenFile(path, flags, mode)
			if err != nil {
				return err
			}
			_, writeErr := file.Write(data)
			return errors.Join(writeErr, file.Close())
		},
		temp: os.MkdirTemp, mkdir: os.Mkdir, chmod: os.Chmod,
		unlink: syscall.Unlink, rmdir: syscall.Rmdir,
	}
}

const gateOutputLimit = 64 * 1024

func gateCommandEnv(env map[string]string) []string {
	entries := make([]string, 0, len(env))
	for key, value := range env {
		entries = append(entries, key+"="+value)
	}
	slices.Sort(entries)
	return entries
}

func gateDiskCommand(args ...string) CommandOptions {
	return CommandOptions{
		Argv: append([]string{"/usr/bin/hdiutil"}, args...),
		Cwd:  "/", Env: gateCommandEnv(environment("/var/empty", "/private/tmp", "/var/empty")),
		Timeout: 30 * time.Second, OutputLimit: gateOutputLimit,
	}
}

func gateBuildCommand(tools gateToolchain, protected []string, mount, cwd, binary string, files []string) ([]string, CommandOptions, error) {
	policy, err := goPolicy(tools.goPath, protected, &goPolicyBuild{tools.tools, tools.root, mount})
	if err != nil {
		return nil, CommandOptions{}, err
	}
	args := goBuildArgs(binary, files)
	env := environment(filepath.Join(mount, "home"), filepath.Join(mount, "tmp"), filepath.Join(mount, "config"))
	options := CommandOptions{
		Argv: append([]string{"/usr/bin/sandbox-exec", "-p", policy, tools.goPath}, args...),
		Cwd:  cwd, Env: gateCommandEnv(goBuildEnvironment(env, cwd, mount, tools.root)),
		Timeout: 120 * time.Second, OutputLimit: gateOutputLimit,
	}
	return args, options, nil
}

func gateRuntimeOptions(mount, binary string, protected []string) (CommandOptions, error) {
	policy, err := goPolicy(binary, protected, nil)
	if err != nil {
		return CommandOptions{}, err
	}
	env := environment("/var/empty", "/var/empty", "/var/empty")
	env["PWD"] = mount
	return CommandOptions{
		Argv: []string{"/usr/bin/sandbox-exec", "-p", policy, binary},
		Cwd:  mount, Env: gateCommandEnv(env), Timeout: 5 * time.Second, OutputLimit: gateOutputLimit,
	}, nil
}

func gateExited(result CommandResult) bool {
	// Ignore output, but use the same exit and signal criteria as a check.
	result.Stdout, result.Stderr = nil, nil
	return matches(gateStep{kind: "check"}, result)
}

func (g nativeGoGate) disk(args ...string) error {
	result, err := g.run(gateDiskCommand(args...))
	if err != nil {
		return fmt.Errorf("hdiutil %q: %w", args, err)
	}
	if !gateExited(result) {
		return fmt.Errorf("hdiutil %q failed: %+v", args, result)
	}
	return nil
}

type gateScratch struct {
	root, image, mount     string
	ready, tried, attached bool
}

func (g nativeGoGate) withScratch(work func(string) error) (err error) {
	root, err := g.fs.temp("/private/tmp", "maxxing-native-gate-")
	if err != nil {
		return fmt.Errorf("create Go gate scratch: %w", err)
	}
	s := gateScratch{root: root, image: filepath.Join(root, "scratch.dmg"), mount: filepath.Join(root, "mount")}
	defer func() { err = errors.Join(err, g.cleanScratch(s)) }()
	if err := g.fs.mkdir(s.mount, 0o700); err != nil {
		return fmt.Errorf("create Go gate mount: %w", err)
	}
	s.ready = true
	if err := g.disk(createImageArgs(s.image, "256m")...); err != nil {
		return err
	}
	s.tried = true
	if err := g.disk("attach", "-nobrowse", "-noautoopen", "-mountpoint", s.mount, s.image); err != nil {
		return err
	}
	s.attached = true
	same, err := g.sameScratchDevice(s, g.fs.info)
	if err != nil {
		return err
	}
	if same {
		return fmt.Errorf("Go gate scratch is not a mounted volume: %q", s.mount)
	}
	return work(s.mount)
}

func (g nativeGoGate) sameScratchDevice(s gateScratch, mountInfo func(string) (gateFileInfo, error)) (bool, error) {
	mount, err := mountInfo(s.mount)
	if err != nil {
		return false, fmt.Errorf("stat Go gate mount: %w", err)
	}
	root, err := g.fs.info(s.root)
	if err != nil {
		return false, fmt.Errorf("stat Go gate scratch: %w", err)
	}
	return mount.dev == root.dev, nil
}

func (g nativeGoGate) detachScratch(s gateScratch) error {
	if err := g.disk("detach", s.mount); err != nil {
		if forced := g.disk("detach", "-force", s.mount); forced != nil {
			return fmt.Errorf("detach Go gate scratch %q: %w", s.mount, errors.Join(err, forced))
		}
	}
	return nil
}

func (g nativeGoGate) cleanScratch(s gateScratch) (err error) {
	if s.tried {
		detach := true
		if !s.attached {
			physical, resolveErr := g.fs.resolve(s.mount)
			switch {
			case resolveErr != nil:
				err = fmt.Errorf("resolve Go gate mount after attach error: %w", resolveErr)
			case physical == s.mount:
				same, statErr := g.sameScratchDevice(s, g.fs.info)
				detach, err = !same, statErr
			}
		}
		if detach {
			err = errors.Join(err, g.detachScratch(s))
		}
	}
	if s.ready {
		// Check the target device: a symlink can be on scratch while its target is still mounted.
		same, statErr := g.sameScratchDevice(s, g.fs.stat)
		if statErr != nil {
			return errors.Join(err, statErr, fmt.Errorf("cannot safely remove Go gate image %q", s.image))
		}
		if !same {
			return errors.Join(err, fmt.Errorf("preserving attached Go gate image %q", s.image))
		}
		if removeErr := g.fs.unlink(s.image); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
			err = errors.Join(err, fmt.Errorf("remove Go gate image: %w", removeErr))
		}
		if removeErr := g.fs.rmdir(s.mount); removeErr != nil {
			err = errors.Join(err, fmt.Errorf("remove Go gate mount directory: %w", removeErr))
		}
	}
	if removeErr := g.fs.rmdir(s.root); removeErr != nil {
		err = errors.Join(err, fmt.Errorf("remove Go gate scratch directory: %w", removeErr))
	}
	return err
}
