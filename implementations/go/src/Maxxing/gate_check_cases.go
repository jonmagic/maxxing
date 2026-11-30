package main

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"syscall"
)

func goGateFixture() error {
	for _, test := range []func() error{gfSuccess, gfPreflight, gfFailures, gfPlannerCoverage} {
		if err := test(); err != nil {
			return err
		}
	}
	return nil
}

func gfReject(f *gateFixture, name, diagnostic string, descriptors int, read bool) error {
	got, err := f.execute()
	if err == nil || !strings.Contains(err.Error(), diagnostic) || len(got)+len(f.commands)+len(f.events("temp ")) != 0 ||
		len(f.events("open ")) != descriptors || len(f.events("close ")) != descriptors ||
		(len(f.events("read ")) != 0) != read {
		return fmt.Errorf("%s: expected preflight rejection (%s), got %v; calls %v", name, diagnostic, err, f.log)
	}
	return nil
}

func gfPreflight() error {
	for _, osArch := range [][2]string{{"linux", "arm64"}, {"darwin", "amd64"}} {
		f := newGateFixture()
		f.g.goos, f.g.arch = osArch[0], osArch[1]
		if err := gfReject(f, strings.Join(osArch[:], "/"), "darwin/arm64", 0, false); err != nil {
			return err
		}
	}
	for _, path := range []string{"snapshot", "/", "/x/../snapshot"} {
		f := newGateFixture()
		f.snapshot = path
		if err := gfReject(f, path, "canonical Go gate snapshot", 0, false); err != nil {
			return err
		}
	}
	for _, tc := range []struct{ path, diagnostic string }{
		{"/opt/homebrew/bin/go", "Homebrew Cellar"}, {gfGo, gfGo},
		{gfTools + "compile", "compile"}, {gfTools + "asm", "asm"}, {gfTools + "link", "link"},
		{gfSnapshot, "canonical Go gate snapshot"}, {gfPackage, "immutable Go source directory"},
		{gfSnapshot + "/implementations/go", "immutable Go source directory"},
	} {
		f := newGateFixture()
		f.paths[tc.path] = tc.path + "-alias"
		if err := gfReject(f, "alias "+tc.path, tc.diagnostic, 0, false); err != nil {
			return err
		}
	}
	for _, tc := range []struct {
		path string
		mode uint32
	}{
		{gfGo, syscall.S_IFDIR | 0o755}, {gfGo, syscall.S_IFREG | 0o655},
		{gfTools + "compile", syscall.S_IFIFO | 0o755}, {gfRoot + "/pkg", syscall.S_IFREG | 0o755},
		{gfRoot + "/pkg", syscall.S_IFDIR | 0o777}, {"/opt/homebrew/Cellar", syscall.S_IFDIR | 0o775},
		{gfPackage, syscall.S_IFREG | 0o555}, {gfSnapshot, syscall.S_IFDIR | 0o557},
	} {
		f := newGateFixture()
		m := f.meta[tc.path]
		m.mode = tc.mode
		f.meta[tc.path] = m
		if err := gfReject(f, fmt.Sprintf("%s mode %o", tc.path, tc.mode), tc.path, 0, false); err != nil {
			return err
		}
	}
	for _, tc := range []struct {
		name, diagnostic string
		edit             func(*gateFixture)
		absent           []string
	}{
		{"Go version", "Homebrew Cellar", func(f *gateFixture) {
			f.paths["/opt/homebrew/bin/go"] = "/opt/homebrew/Cellar/go/libexec/bin/go"
		}, nil},
		{"checks", "validate Go gate checks", func(f *gateFixture) { f.checks[0].Args = []string{"\x00"} }, []string{"cwd", "resolve /state", "resolve " + gfSnapshot}},
		{"protected paths", "protect", func(f *gateFixture) { f.fail = "resolve /state" }, []string{"resolve " + gfSnapshot}},
		{"directory spelling", "directory spelling", func(f *gateFixture) { f.listings[gfSnapshot] = []string{"Implementations"} }, nil},
		{"missing entry", "", func(f *gateFixture) { delete(f.sources, gateGoRoot+"main.go") }, nil},
	} {
		f := newGateFixture()
		tc.edit(f)
		if err := gfReject(f, tc.name, tc.diagnostic, 0, false); err != nil {
			return err
		}
		if len(tc.absent) > 0 && len(f.events(tc.absent...)) != 0 {
			return fmt.Errorf("%s: preflight out of order: %v", tc.name, f.log)
		}
	}
	for _, names := range [][]string{{"main.go"}, {"main.go", "z.go", "extra"}, {"Main.go", "z.go"}} {
		f := newGateFixture()
		f.listings[gfPackage] = names
		if err := gfReject(f, fmt.Sprint(names), "exact Go source names", 0, false); err != nil {
			return err
		}
	}
	const regular = syscall.S_IFREG | 0o444
	for _, m := range []gateFileInfo{
		{mode: syscall.S_IFIFO | 0o444, links: 1, size: 5},
		{mode: regular, links: 2, size: 5},
		{mode: regular | 0o020, links: 1, size: 5},
		{mode: regular, links: 1, size: 4},
	} {
		f := newGateFixture()
		f.descriptors[gfMain] = m
		if err := gfReject(f, fmt.Sprint(m), "source descriptor", 1, false); err != nil {
			return err
		}
	}
	for _, data := range []string{"MAIN\n", "main", "main\nX"} {
		f := newGateFixture()
		f.data[gfMain] = data
		if err := gfReject(f, fmt.Sprintf("source bytes %q", data), "bytes do not match", 1, true); err != nil {
			return err
		}
	}
	return nil
}

type gfCase struct {
	name, diagnostic, receipts string
	edit                       func(*gateFixture)
	detaches                   int
	keep                       bool
}

func gfFailures() error {
	const stage = "write " + gfSource + "/main.go "
	for _, tc := range []gfCase{
		{"no checks", "", "BH", func(f *gateFixture) {
			f.checks = nil
			f.meta[gfBinary] = gateFileInfo{mode: syscall.S_IFREG | 0o500, uid: 501, links: 1}
		}, 1, false},
		{"candidate alias", "candidate", "B", func(f *gateFixture) { f.paths[gfBinary] = "/alias" }, 1, false},
		{"stage error", "stage Go source", "", func(f *gateFixture) { f.fail = stage }, 1, false},
		{"same device", "not a mounted volume", "", func(f *gateFixture) { f.volume = 1 }, 1, false},
		{"mount stat", "stat Go gate mount", "", func(f *gateFixture) { f.fail = "stat " + gfMount }, 1, true},
		{"unmounted attach error", "attach", "", func(f *gateFixture) { f.attachErr, f.attachMount = true, false }, 0, false},
		{"mounted attach error", "attach", "", func(f *gateFixture) { f.attachErr = true }, 1, false},
		{"aliased attach error", "attach", "", func(f *gateFixture) {
			f.attachErr, f.attachMount, f.paths[gfMount] = true, false, "/alias"
		}, 1, false},
		{"aliased mounted attach error with failed detach", "preserving attached", "", func(f *gateFixture) {
			f.attachErr, f.detachFails, f.paths[gfMount] = true, 2, "/alias"
		}, 2, true},
		{"forced detach", "", "BHcC", func(f *gateFixture) { f.detachFails = 1 }, 2, false},
		{"failed detach", "detach", "BHcC", func(f *gateFixture) { f.detachFails = 2 }, 2, true},
		{"stuck volume", "preserving attached", "BHcC", func(f *gateFixture) { f.sticky = true }, 1, true},
		{"stage and detach fail", "stage Go source", "", func(f *gateFixture) { f.fail, f.detachFails = stage, 2 }, 2, true},
	} {
		if err := tc.check(); err != nil {
			return err
		}
	}
	for _, r := range []CommandResult{
		gfExit(1, ""),
		classifyCommand("", syscall.WaitStatus(syscall.SIGTERM)),
		classifyCommand(CommandStatus("timeout"), syscall.WaitStatus(0)),
	} {
		name := fmt.Sprintf("exit %+v", r)
		if err := (gfCase{"build " + name, "", "b", func(f *gateFixture) { f.build = r }, 1, false}).check(); err != nil {
			return err
		}
		r.Stdout = []byte(gfHealth)
		if err := gfBadHealth(name, r); err != nil {
			return err
		}
	}
	for _, stdout := range []string{"", "PASS GoHealthFixture", "PASS GoHealthFixture\r\n", gfHealth + "\n", "prefix " + gfHealth, gfHealth + "suffix", "PASS other\n"} {
		if err := gfBadHealth(fmt.Sprintf("stdout %q", stdout), gfExit(0, stdout)); err != nil {
			return err
		}
	}
	r := gfExit(0, gfHealth)
	r.Stderr = []byte("warning")
	if err := gfBadHealth("stderr", r); err != nil {
		return err
	}
	const valid = syscall.S_IFREG | 0o500
	bad := []gateFileInfo{
		{mode: syscall.S_IFDIR | 0o500, uid: 501, links: 1},
		{mode: valid, uid: 501, links: 2},
		{mode: valid, uid: 502, links: 1},
	}
	for _, m := range []uint32{0o100, 0o400, 0o520, 0o502, 0o1500, 0o2500, 0o4500} {
		bad = append(bad, gateFileInfo{mode: syscall.S_IFREG | m, uid: 501, links: 1})
	}
	for _, m := range bad {
		tc := gfCase{fmt.Sprintf("candidate %+v", m), "candidate", "B", func(f *gateFixture) { f.meta[gfBinary] = m }, 1, false}
		if err := tc.check(); err != nil {
			return err
		}
	}
	return nil
}

func gfBadHealth(name string, r CommandResult) error {
	return (gfCase{"health " + name, "", "Bh", func(f *gateFixture) { f.health = r }, 1, false}).check()
}

func gfRemovals() []string {
	return []string{"unlink " + gfImage, "rmdir " + gfMount, "rmdir " + gfScratch}
}

func (tc gfCase) check() error {
	f := newGateFixture()
	tc.edit(f)
	got, err := f.execute()
	if (err != nil) != (tc.diagnostic != "") || err != nil && !strings.Contains(err.Error(), tc.diagnostic) {
		return fmt.Errorf("%s: expected error containing %q, got %v", tc.name, tc.diagnostic, err)
	}
	if tc.keep && tc.diagnostic == "stage Go source" &&
		(!errors.Is(err, gfFailure) || !strings.Contains(err.Error(), "detach") || !strings.Contains(err.Error(), "preserving attached")) {
		return fmt.Errorf("%s: lost operation or cleanup error: %v", tc.name, err)
	}
	var marks []byte
	for _, r := range got {
		m := map[string]byte{"build": 'b', "health": 'h', "check": 'c'}[r.kind]
		if m == 'h' && !slices.Equal(r.args, []string{"--fixture-go-health"}) {
			return fmt.Errorf("%s: health args %q", tc.name, r.args)
		}
		if r.passed {
			m -= 'a' - 'A'
		}
		marks = append(marks, m)
	}
	if string(marks) != tc.receipts || len(f.events("sandbox ")) != len(tc.receipts) ||
		(len(f.events("resolve "+gfBinary, "stat "+gfBinary)) > 0) != strings.HasPrefix(tc.receipts, "B") ||
		(len(f.events("chmod "+gfBinary)) > 0) != (len(tc.receipts) >= 2) {
		return fmt.Errorf("%s: receipts %q, want %q; calls %v", tc.name, marks, tc.receipts, f.log)
	}
	var cleanup []string
	for i, o := range f.commands {
		if o.Argv[0] != "/usr/bin/hdiutil" || o.Argv[1] != "detach" {
			continue
		}
		args := []string{"detach", gfMount}
		if len(cleanup) == 1 {
			args = []string{"detach", "-force", gfMount}
		}
		if err := gfVerify(tc.name+" detach", o, gfDiskOptions(args...)); err != nil {
			return err
		}
		cleanup = append(cleanup, "disk "+strings.Join(args, " "))
		if i+tc.detaches-len(cleanup)+1 != len(f.commands) {
			return fmt.Errorf("%s: detach not at end of process sequence", tc.name)
		}
	}
	if len(cleanup) != tc.detaches {
		return fmt.Errorf("%s: got %d detaches, want %d", tc.name, len(cleanup), tc.detaches)
	}
	if !tc.keep {
		cleanup = append(cleanup, gfRemovals()...)
	}
	return gfVerify(tc.name+" cleanup", f.events("disk detach", "unlink ", "rmdir "), cleanup)
}
