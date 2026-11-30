package main

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	gfSnapshot = "/snapshot"
	gfPackage  = gfSnapshot + "/implementations/go/src/Maxxing"
	gfMain     = gfPackage + "/main.go"
	gfZ        = gfPackage + "/z.go"
	gfRoot     = "/opt/homebrew/Cellar/go/1.26.0/libexec"
	gfGo       = gfRoot + "/bin/go"
	gfTools    = gfRoot + "/pkg/tool/darwin_arm64/"
	gfScratch  = "/private/tmp/maxxing-native-gate-fixture"
	gfMount    = gfScratch + "/mount"
	gfImage    = gfScratch + "/scratch.dmg"
	gfSource   = gfMount + "/source"
	gfBinary   = gfMount + "/candidate"
	gfHealth   = "PASS GoHealthFixture\n"
)

var gfFailure = errors.New("injected fixture failure")

type gateFixture struct {
	g                   nativeGoGate
	snapshot            string
	sources             map[string][]byte
	checks              []queueCheck
	paths               map[string]string
	meta, descriptors   map[string]gateFileInfo
	listings            map[string][]string
	data                map[string]string
	log                 []string
	commands            []CommandOptions
	build, health       CommandResult
	fail                string
	onTemp              func()
	attachErr, mounted  bool
	attachMount, sticky bool
	detachFails         int
	volume              uint64
}

type gateFixtureFile struct {
	*strings.Reader
	f    *gateFixture
	path string
}

func (f *gateFixture) note(call string) error {
	f.log = append(f.log, call)
	if f.fail != "" && strings.HasPrefix(call, f.fail) {
		return gfFailure
	}
	return nil
}

func (r gateFixtureFile) info() (gateFileInfo, error) {
	err := r.f.note("fstat " + r.path)
	return r.f.descriptors[r.path], err
}

func (r gateFixtureFile) Read(p []byte) (int, error) {
	if err := r.f.note("read " + r.path); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func (r gateFixtureFile) Close() error { return r.f.note("close " + r.path) }

func gfExit(code int, stdout string) CommandResult {
	r := classifyCommand("", syscall.WaitStatus(code<<8))
	r.Stdout = []byte(stdout)
	return r
}

func newGateFixture() *gateFixture {
	f := &gateFixture{
		snapshot: gfSnapshot, paths: map[string]string{"/opt/homebrew/bin/go": gfGo, "/data/store": "/sealed", "/state": "/sealed/receipts"},
		meta: map[string]gateFileInfo{}, descriptors: map[string]gateFileInfo{}, listings: map[string][]string{},
		sources: map[string][]byte{gateGoRoot + "z.go": []byte("z\n"), gateGoRoot + "main.go": []byte("main\n")},
		data:    map[string]string{gfMain: "main\n", gfZ: "z\n"},
		checks:  []queueCheck{{Args: []string{"first", "arg"}, ExpectedOutput: "expected"}, {Args: []string{"second"}, ExpectedOutput: "ok"}},
		build:   gfExit(0, "build output"), health: gfExit(0, gfHealth), attachMount: true, volume: 2,
	}
	f.build.Stderr = []byte("build diagnostic")
	for path, data := range f.data {
		f.descriptors[path] = gateFileInfo{mode: syscall.S_IFREG | 0o444, links: 1, size: int64(len(data))}
	}
	for dir := gfPackage; ; dir = filepath.Dir(dir) {
		f.meta[dir] = gateFileInfo{mode: syscall.S_IFDIR | 0o555}
		if dir == gfSnapshot {
			break
		}
		f.listings[filepath.Dir(dir)] = []string{filepath.Base(dir)}
	}
	f.listings[gfPackage] = []string{"z.go", "main.go"}
	for _, exe := range []string{gfGo, gfTools + "compile", gfTools + "asm", gfTools + "link"} {
		f.meta[exe] = gateFileInfo{mode: syscall.S_IFREG | 0o755}
		for dir := filepath.Dir(exe); ; dir = filepath.Dir(dir) {
			f.meta[dir] = gateFileInfo{mode: syscall.S_IFDIR | 0o755}
			if dir == "/" {
				break
			}
		}
	}
	f.meta[gfBinary] = gateFileInfo{mode: syscall.S_IFREG | 0o755, uid: 501, links: 1}
	f.g = nativeGoGate{"darwin", "arm64", func() (int, int, []int, error) { return 502, 501, []int{80}, nil }, f.run, gateFS{
		cwd: func() (string, error) { return "/data", f.note("cwd") },
		resolve: func(path string) (string, error) {
			if err := f.note("resolve " + path); err != nil {
				return "", err
			}
			if value, ok := f.paths[path]; ok {
				return value, nil
			}
			if path == "/data/store/receipts" {
				return "", fs.ErrNotExist
			}
			return path, nil
		},
		info: func(path string) (gateFileInfo, error) {
			if err := f.note("stat " + path); err != nil {
				return gateFileInfo{}, err
			}
			switch path {
			case gfMount:
				if target := f.paths[path]; target != "" && target != path {
					return gateFileInfo{mode: syscall.S_IFLNK | 0o777, dev: 1}, nil
				}
				if f.mounted {
					return gateFileInfo{dev: f.volume}, nil
				}
				return gateFileInfo{dev: 1}, nil
			case gfScratch:
				return gateFileInfo{dev: 1}, nil
			}
			if v, ok := f.meta[path]; ok {
				return v, nil
			}
			return gateFileInfo{}, fs.ErrNotExist
		},
		stat: func(path string) (gateFileInfo, error) {
			if err := f.note("stat " + path + " (follow)"); err != nil {
				return gateFileInfo{}, err
			}
			if path != gfMount {
				return gateFileInfo{}, fmt.Errorf("unexpected follow-stat path: %q", path)
			}
			if f.mounted {
				return gateFileInfo{dev: f.volume}, nil
			}
			return gateFileInfo{dev: 1}, nil
		},
		names: func(path string) ([]string, error) {
			return slices.Clone(f.listings[path]), f.note("list " + path)
		},
		open: func(path string, flags int, mode fs.FileMode) (gateReadFile, error) {
			if err := f.note(fmt.Sprintf("open %s %o %04o", path, flags, mode)); err != nil {
				return nil, err
			}
			return gateFixtureFile{strings.NewReader(f.data[path]), f, path}, nil
		},
		write: func(path string, flags int, mode fs.FileMode, data []byte) error {
			return f.note(fmt.Sprintf("write %s %o %04o %q", path, flags, mode, data))
		},
		temp: func(dir, prefix string) (string, error) {
			if f.onTemp != nil {
				f.onTemp()
			}
			return gfScratch, f.note("temp " + dir + " " + prefix)
		},
		mkdir:  func(path string, mode fs.FileMode) error { return f.note(fmt.Sprintf("mkdir %s %04o", path, mode)) },
		chmod:  func(path string, mode fs.FileMode) error { return f.note(fmt.Sprintf("chmod %s %04o", path, mode)) },
		unlink: func(path string) error { return f.note("unlink " + path) },
		rmdir:  func(path string) error { return f.note("rmdir " + path) },
	}}
	return f
}

func (f *gateFixture) run(o CommandOptions) (CommandResult, error) {
	f.commands = append(f.commands, o)
	a := o.Argv
	if len(a) >= 2 && a[0] == "/usr/bin/hdiutil" {
		f.note("disk " + strings.Join(a[1:], " "))
		switch a[1] {
		case "create":
			return gfExit(0, ""), nil
		case "attach":
			f.mounted = f.attachMount
			if f.attachErr {
				return gfExit(1, ""), nil
			}
			return gfExit(0, ""), nil
		case "detach":
			if f.detachFails > 0 {
				f.detachFails--
				return gfExit(1, ""), nil
			}
			f.mounted = f.sticky && f.mounted
			return gfExit(0, ""), nil
		}
	}
	if len(a) >= 5 && a[0] == "/usr/bin/sandbox-exec" {
		f.note("sandbox " + a[4])
		switch a[4] {
		case "build":
			return f.build, nil
		case "--fixture-go-health":
			return f.health, nil
		case "first":
			return gfExit(0, "wrong\n"), nil
		case "second":
			return gfExit(0, "ok\r\n"), nil
		}
	}
	return CommandResult{}, fmt.Errorf("unexpected fixture command: %q", a)
}

func (f *gateFixture) execute() ([]gateResult, error) {
	return f.g.execute(f.snapshot, f.sources, f.checks, "store/receipts", "/state")
}

func (f *gateFixture) events(prefixes ...string) []string {
	var got []string
	for _, call := range f.log {
		for _, prefix := range prefixes {
			if strings.HasPrefix(call, prefix) {
				got = append(got, call)
				break
			}
		}
	}
	return got
}

func gfVerify(label string, got, want any) error {
	if !reflect.DeepEqual(got, want) {
		return fmt.Errorf("%s: got %#v; want %#v", label, got, want)
	}
	return nil
}

func gfDiskOptions(args ...string) CommandOptions {
	return CommandOptions{
		Argv: append([]string{"/usr/bin/hdiutil"}, args...),
		Cwd:  "/",
		Env: []string{
			"HOME=/var/empty", "LC_ALL=C", "OPENSSL_CONF=/dev/null", "PATH=/usr/bin:/bin",
			"TMPDIR=/private/tmp", "XDG_CONFIG_HOME=/var/empty",
		},
		Timeout: 30 * time.Second, OutputLimit: 65536,
	}
}

func gfSuccess() error {
	f := newGateFixture()
	f.meta["/opt/homebrew/Cellar"] = gateFileInfo{mode: syscall.S_IFDIR | 0o775, uid: 501, gid: 80}
	f.onTemp = func() { f.sources[gateGoRoot+"main.go"][0] = 'X'; f.data[gfMain] = "changed" }
	got, err := f.execute()
	if err != nil {
		return err
	}
	tools := []string{gfTools + "compile", gfTools + "asm", gfTools + "link"}
	protected := []string{"/data/store/receipts", "/sealed/receipts", "/state"}
	buildPolicy, err := goPolicy(gfGo, protected, &goPolicyBuild{tools, gfRoot, gfMount})
	if err != nil {
		return err
	}
	runtimePolicy, err := goPolicy(gfBinary, append(protected, gfSnapshot, gfRoot), nil)
	if err != nil {
		return err
	}
	args := []string{"build", "-trimpath", "-p=1", "-buildvcs=false", "-ldflags=-linkmode=internal", "-o", gfBinary}
	for _, path := range []string{gfMain, gfZ} {
		args = append(args, gfSource+"/"+filepath.Base(path))
	}
	sandbox := func(policy, exe, cwd string, seconds time.Duration, env, args []string) CommandOptions {
		slices.Sort(env)
		return CommandOptions{Argv: append([]string{"/usr/bin/sandbox-exec", "-p", policy, exe}, args...),
			Cwd: cwd, Env: env, Timeout: seconds * time.Second, OutputLimit: 65536}
	}
	env := func(home, tmp, config, cwd string) []string {
		return []string{"HOME=" + home, "LC_ALL=C", "OPENSSL_CONF=/dev/null", "PATH=/usr/bin:/bin",
			"PWD" + "=" + cwd, "TMPDIR=" + tmp, "XDG_CONFIG_HOME=" + config}
	}
	buildEnv := append(env(gfMount+"/home", gfMount+"/tmp", gfMount+"/config", gfSource),
		"CGO_ENABLED=0", "GO111MODULE=off", "GOCACHE="+gfMount+"/cache", "GOENV=off",
		"GOPATH="+gfMount+"/gopath", "GOPROXY=off", "GOROOT="+gfRoot, "GOSUMDB=off", "GOTOOLCHAIN=local", "GOWORK=off")
	commands := []CommandOptions{
		gfDiskOptions("create", "-size", "256m", "-fs", "HFS+", "-volname", "MaxxingGate", gfImage),
		gfDiskOptions("attach", "-nobrowse", "-noautoopen", "-mountpoint", gfMount, gfImage),
		sandbox(buildPolicy, gfGo, gfSource, 120, buildEnv, args),
	}
	receipts := []gateResult{{CommandResult: f.build, kind: "build", args: args, passed: true}}
	for _, r := range []gateResult{
		{CommandResult: f.health, kind: "health", args: []string{"--fixture-go-health"}, passed: true},
		{CommandResult: gfExit(0, "wrong\n"), kind: "check", args: []string{"first", "arg"}},
		{CommandResult: gfExit(0, "ok\r\n"), kind: "check", args: []string{"second"}, passed: true},
	} {
		commands = append(commands, sandbox(runtimePolicy, gfBinary, gfMount, 5, env("/var/empty", "/var/empty", "/var/empty", gfMount), r.args))
		receipts = append(receipts, r)
	}
	if err := gfVerify("commands", f.commands, append(commands, gfDiskOptions("detach", gfMount))); err != nil {
		return err
	}
	if err := gfVerify("receipts", got, receipts); err != nil {
		return err
	}
	calls := []string{"resolve /opt/homebrew/bin/go", "resolve " + gfGo}
	for _, tool := range tools {
		calls = append(calls, "resolve "+tool)
	}
	calls = append(calls, "cwd", "resolve /data/store/receipts", "resolve /data/store", "resolve /state")
	for _, path := range []string{gfMain, gfZ} {
		calls = append(calls, fmt.Sprintf("open %s %o 0000", path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK),
			"fstat "+path, "read "+path, "read "+path, "close "+path)
	}
	calls = append(calls, "temp /private/tmp maxxing-native-gate-", "mkdir "+gfMount+" 0700", "disk create", "disk attach")
	for _, dir := range []string{"home", "tmp", "config", "source"} {
		calls = append(calls, "mkdir "+gfMount+"/"+dir+" 0700")
	}
	for i, data := range []string{"main\n", "z\n"} {
		calls = append(calls, fmt.Sprintf("write %s %o 0444 %q", args[7+i], syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL, data))
	}
	calls = append(calls, "chmod "+gfSource+" 0500", "sandbox build", "resolve "+gfBinary, "stat "+gfBinary, "chmod "+gfBinary+" 0500",
		"sandbox --fixture-go-health", "sandbox first", "sandbox second", "disk detach "+gfMount)
	calls = append(calls, gfRemovals()...)
	events := f.events("resolve /opt/", "cwd", "resolve /data/", "resolve /state", "open ", "fstat ", "read ", "close ",
		"temp ", "mkdir ", "disk ", "write ", "chmod ", "resolve "+gfBinary, "stat "+gfBinary, "sandbox ", "unlink ", "rmdir ")
	for i, event := range events {
		if strings.HasPrefix(event, "disk create ") || strings.HasPrefix(event, "disk attach ") {
			events[i] = strings.Join(strings.Fields(event)[:2], " ")
		}
	}
	return gfVerify("gate operation order", events, calls)
}

func goHealthFixture() error {
	return runGoHealthFixtures(func(fixture func() error) error { return fixture() })
}

func runGoHealthFixtures(runFixture func(func() error) error) error {
	for i, fixture := range []func() error{
		goStateLockFixture, goStateLedgerFixture, goStateReceiptsFixture, goReviewFixture,
		goInferenceFixture, goCommandFixture, goContractsFixture, goPlannerFixture, goGatePolicyFixture,
		goGitObjectsFixture, goGitStorageFixture, goGitPinFixture, goGitLandFixture,
	} {
		if err := runFixture(fixture); err != nil {
			return fmt.Errorf("health fixture %d: %w", i+1, err)
		}
	}
	return nil
}

func gfPlannerCoverage() error {
	var stdout, stderr bytes.Buffer
	status := run([]string{"--fixture-go-planner"}, &stdout, &stderr)
	if status != 0 || stdout.String() != "PASS GoPlannerFixture\n" || stderr.Len() != 0 {
		return fmt.Errorf("planner fixture command: status %d, stdout %q, stderr %q; want status 0 and only the planner PASS line", status, stdout.String(), stderr.String())
	}

	planner := reflect.ValueOf(goPlannerFixture).Pointer()
	calls := 0
	if err := runGoHealthFixtures(func(fixture func() error) error {
		if reflect.ValueOf(fixture).Pointer() == planner {
			calls++
		}
		return nil
	}); err != nil {
		return err
	}
	if calls != 1 {
		return fmt.Errorf("health dispatched the planner fixture %d times; want 1", calls)
	}
	err := runGoHealthFixtures(func(fixture func() error) error {
		if reflect.ValueOf(fixture).Pointer() == planner {
			return gfFailure
		}
		return nil
	})
	if !errors.Is(err, gfFailure) {
		return fmt.Errorf("health did not propagate planner failure: %v", err)
	}
	return nil
}
