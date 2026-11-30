package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"syscall"
)

const gateHealthArg = "--fixture-go-health"
const gateHealthLine = "PASS GoHealthFixture\n"

var gateGoExecutable = regexp.MustCompile(`^/opt/homebrew/Cellar/go/[^/]+/libexec/bin/go$`)

type nativeGoGate struct {
	goos, arch string
	identity   func() (int, int, []int, error)
	run        func(CommandOptions) (CommandResult, error)
	fs         gateFS
}

type gateToolchain struct {
	goPath string
	root   string
	tools  []string
}

type gateSource struct {
	name string
	data []byte
}

func runGoGate(snapshot string, sources map[string][]byte, checks []queueCheck, store, state string) ([]gateResult, error) {
	g := nativeGoGate{runtime.GOOS, runtime.GOARCH, systemGateIdentity, runCommand, systemGateFS()}
	return g.execute(snapshot, sources, checks, store, state)
}

func (g nativeGoGate) toolchain() (gateToolchain, error) {
	if g.goos != "darwin" || g.arch != "arm64" {
		return gateToolchain{}, errors.New("Go gate requires darwin/arm64")
	}
	goPath, err := g.fs.resolve("/opt/homebrew/bin/go")
	if err != nil {
		return gateToolchain{}, fmt.Errorf("resolve Homebrew Go: %w", err)
	}
	if !gateGoExecutable.MatchString(goPath) || filepath.Clean(goPath) != goPath {
		return gateToolchain{}, fmt.Errorf("Go is not a physical Homebrew Cellar executable: %q", goPath)
	}
	uid, euid, groups, err := g.identity()
	if err != nil {
		return gateToolchain{}, fmt.Errorf("read Go gate identity: %w", err)
	}
	pin := func(path string) (string, error) {
		return pinExecutable(path, g.fs.resolve, g.fs.pinInfo, &uid, &euid, groups)
	}
	toolchain := gateToolchain{goPath: goPath, root: filepath.Dir(filepath.Dir(goPath))}
	if _, err := pin(goPath); err != nil {
		return gateToolchain{}, err
	}
	for _, name := range []string{"compile", "asm", "link"} {
		path, err := pin(filepath.Join(toolchain.root, "pkg/tool/darwin_arm64", name))
		if err != nil {
			return gateToolchain{}, err
		}
		toolchain.tools = append(toolchain.tools, path)
	}
	return toolchain, nil
}

func (g nativeGoGate) protected(store, state string) ([]string, error) {
	cwd := "/"
	if !filepath.IsAbs(store) || !filepath.IsAbs(state) {
		var err error
		cwd, err = g.fs.cwd()
		if err != nil {
			return nil, fmt.Errorf("resolve gate working directory: %w", err)
		}
	}
	var paths []string
	for _, path := range []string{store, state} {
		resolved, err := protectedPath(path, cwd, g.fs.resolve)
		if err != nil {
			return nil, fmt.Errorf("protect %q: %w", path, err)
		}
		for _, path := range resolved {
			if !slices.Contains(paths, path) {
				paths = append(paths, path)
			}
		}
	}
	return paths, nil
}

func (fs gateFS) requirePhysical(path string) error {
	physical, err := fs.resolve(path)
	if err != nil {
		return fmt.Errorf("resolve %q: %w", path, err)
	}
	if physical != path {
		return fmt.Errorf("%q resolves to %q", path, physical)
	}
	return nil
}

func (fs gateFS) verifySources(snapshot string, sources map[string][]byte) ([]gateSource, error) {
	if snapshot == "/" || !filepath.IsAbs(snapshot) || filepath.Clean(snapshot) != snapshot {
		return nil, fmt.Errorf("invalid canonical Go gate snapshot %q", snapshot)
	}
	if err := fs.requirePhysical(snapshot); err != nil {
		return nil, fmt.Errorf("invalid canonical Go gate snapshot: %w", err)
	}
	paths, err := goSourcePaths(sources)
	if err != nil {
		return nil, err
	}
	pkg := filepath.Join(snapshot, gateGoRoot)
	for dir := pkg; ; dir = filepath.Dir(dir) {
		if err := fs.requirePhysical(dir); err != nil {
			return nil, fmt.Errorf("invalid immutable Go source directory: %w", err)
		}
		info, err := fs.info(dir)
		if err != nil {
			return nil, fmt.Errorf("stat Go source directory %q: %w", dir, err)
		}
		if info.mode&syscall.S_IFMT != syscall.S_IFDIR || info.mode&0o222 != 0 {
			return nil, fmt.Errorf("invalid immutable Go source directory %q", dir)
		}
		if dir == snapshot {
			break
		}
		names, err := fs.names(filepath.Dir(dir))
		if err != nil {
			return nil, fmt.Errorf("list parent of Go source directory %q: %w", dir, err)
		}
		if !slices.Contains(names, filepath.Base(dir)) {
			return nil, fmt.Errorf("invalid exact Go source directory spelling %q", dir)
		}
	}

	var names []string
	for _, path := range paths {
		names = append(names, filepath.Base(path))
	}
	entries, err := fs.names(pkg)
	if err != nil {
		return nil, fmt.Errorf("list Go source package %q: %w", pkg, err)
	}
	slices.Sort(entries)
	if !slices.Equal(names, entries) {
		return nil, fmt.Errorf("snapshot %q does not contain the exact Go source names", snapshot)
	}
	verified := make([]gateSource, 0, len(paths))
	for i, path := range paths {
		data, err := fs.verifySource(filepath.Join(snapshot, path), sources[path])
		if err != nil {
			return nil, fmt.Errorf("verify Go source %q: %w", path, err)
		}
		verified = append(verified, gateSource{names[i], data})
	}
	return verified, nil
}

func (fs gateFS) verifySource(path string, expected []byte) (data []byte, err error) {
	file, err := fs.open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, fmt.Errorf("open: %w", err)
	}
	defer func() {
		if closeErr := file.Close(); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("close: %w", closeErr))
		}
	}()
	info, err := file.info()
	if err != nil {
		return nil, fmt.Errorf("stat descriptor: %w", err)
	}
	if info.mode&syscall.S_IFMT != syscall.S_IFREG || info.links != 1 || info.mode&0o222 != 0 || info.size != int64(len(expected)) {
		return nil, errors.New("invalid immutable Go source descriptor")
	}
	data, err = io.ReadAll(io.LimitReader(file, int64(len(expected))+1))
	if err != nil {
		return nil, fmt.Errorf("read descriptor: %w", err)
	}
	if !bytes.Equal(data, expected) {
		return nil, errors.New("Go source bytes do not match snapshot")
	}
	return data, nil
}

func (g nativeGoGate) execute(snapshot string, sources map[string][]byte, checks []queueCheck, store, state string) (results []gateResult, err error) {
	tools, err := g.toolchain()
	if err != nil {
		return nil, err
	}
	steps, err := checkSteps(checks)
	if err != nil {
		return nil, fmt.Errorf("validate Go gate checks: %w", err)
	}
	protected, err := g.protected(store, state)
	if err != nil {
		return nil, err
	}
	verified, err := g.fs.verifySources(snapshot, sources)
	if err != nil {
		return nil, err
	}
	err = g.withScratch(func(mount string) error {
		var runErr error
		results, runErr = g.buildAndCheck(mount, snapshot, tools, protected, verified, checks, steps)
		return runErr
	})
	return results, err
}

func (g nativeGoGate) buildAndCheck(mount, snapshot string, tools gateToolchain, protected []string, sources []gateSource, checks []queueCheck, steps []gateStep) ([]gateResult, error) {
	sourceDir := filepath.Join(mount, "source")
	for _, dir := range []string{filepath.Join(mount, "home"), filepath.Join(mount, "tmp"), filepath.Join(mount, "config"), sourceDir} {
		if err := g.fs.mkdir(dir, 0o700); err != nil {
			return nil, fmt.Errorf("create gate directory %q: %w", dir, err)
		}
	}
	files := make([]string, 0, len(sources))
	for _, source := range sources {
		path := filepath.Join(sourceDir, source.name)
		if err := g.fs.write(path, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL, 0o444, source.data); err != nil {
			return nil, fmt.Errorf("stage Go source %q: %w", path, err)
		}
		files = append(files, path)
	}
	if err := g.fs.chmod(sourceDir, 0o500); err != nil {
		return nil, fmt.Errorf("seal Go source directory: %w", err)
	}
	binary := filepath.Join(mount, "candidate")
	buildArgs, buildCommand, err := gateBuildCommand(tools, protected, mount, sourceDir, binary, files)
	if err != nil {
		return nil, fmt.Errorf("Go build policy: %w", err)
	}
	build, err := g.run(buildCommand)
	if err != nil {
		return nil, fmt.Errorf("run Go build: %w", err)
	}
	passed := gateExited(build)
	results := []gateResult{{CommandResult: build, kind: "build", args: buildArgs, passed: passed}}
	if !passed {
		return results, nil
	}
	if err := g.prepareCandidate(binary); err != nil {
		return results, err
	}
	runtimeProtected := append(slices.Clone(protected), snapshot, tools.root)
	runtimeOptions, err := gateRuntimeOptions(mount, binary, runtimeProtected)
	if err != nil {
		return results, fmt.Errorf("Go runtime policy: %w", err)
	}
	runCandidate := func(args []string) (CommandResult, error) {
		options := runtimeOptions
		options.Argv = append(slices.Clone(options.Argv), args...)
		return g.run(options)
	}
	healthArgs := []string{gateHealthArg}
	health, err := runCandidate(healthArgs)
	if err != nil {
		return results, fmt.Errorf("run Go health: %w", err)
	}
	passed = gateExited(health) && len(health.Stderr) == 0 && string(health.Stdout) == gateHealthLine
	results = append(results, gateResult{CommandResult: health, kind: "health", args: healthArgs, passed: passed})
	if !passed {
		return results, nil
	}
	for i, step := range steps {
		args := slices.Clone(checks[i].Args)
		result, err := runCandidate(args)
		if err != nil {
			return results, fmt.Errorf("run Go check %d: %w", i+1, err)
		}
		results = append(results, gateResult{CommandResult: result, kind: "check", args: args, passed: matches(step, result)})
	}
	return results, nil
}

func (g nativeGoGate) prepareCandidate(path string) error {
	if err := g.fs.requirePhysical(path); err != nil {
		return fmt.Errorf("invalid Go gate candidate: %w", err)
	}
	info, err := g.fs.info(path)
	if err != nil {
		return fmt.Errorf("stat Go gate candidate: %w", err)
	}
	_, euid, _, err := g.identity()
	if err != nil {
		return fmt.Errorf("read Go gate identity: %w", err)
	}
	if info.mode&syscall.S_IFMT != syscall.S_IFREG || info.links != 1 || info.uid != euid ||
		info.mode&0o500 != 0o500 || info.mode&0o7022 != 0 {
		return fmt.Errorf("invalid Go gate candidate mode %04o or identity", info.mode&0o7777)
	}
	if err := g.fs.chmod(path, 0o500); err != nil {
		return fmt.Errorf("seal Go gate candidate: %w", err)
	}
	return nil
}
