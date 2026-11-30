package main

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"syscall"
)

func goGatePolicyFixture() error {
	for _, check := range []func() error{
		gateFixturePolicy, gateFixtureArgsEnv, gateFixtureChecks, gateFixtureSources,
		gateFixtureProtected, gateFixtureTrust, gateFixturePin,
	} {
		if err := check(); err != nil {
			return err
		}
	}
	return nil
}

func gateFixturePolicy() error {
	const checkPolicy = `(version 1)
(deny default)
(deny network*)
(allow sysctl-read)
(allow process-exec (literal "/run/../bin/c\"andidate"))
(deny process-fork)
(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/run/../bin/c\"andidate") (subpath "/usr/lib") (subpath "/System/Library"))
(allow file-write* (literal "/dev/null"))
(deny file-read* file-write* (subpath "/z\\state"))
(deny file-read* file-write* (subpath "/a<store>"))`
	const buildPolicy = `(version 1)
(deny default)
(deny network*)
(allow sysctl-read)
(allow process-exec (literal "/tool/go") (literal "/tool/z") (literal "/tool/a"))
(allow process-fork)
(allow file-read* (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/tool/go") (subpath "/usr/lib") (subpath "/System/Library") (subpath "/go") (subpath "/scratch"))
(allow file-write* (subpath "/scratch"))
(deny file-read* file-write* (subpath "/z\\state"))
(deny file-read* file-write* (subpath "/a<store>"))`
	for _, tc := range []struct {
		exe, want string
		build     *goPolicyBuild
	}{
		{`/run/../bin/c"andidate`, checkPolicy, nil},
		{"/tool/go", buildPolicy, &goPolicyBuild{[]string{"/tool/z", "/tool/a"}, "/go", "/scratch"}},
	} {
		got, err := goPolicy(tc.exe, []string{`/z\state`, "/a<store>"}, tc.build)
		if err != nil || got != tc.want {
			return fmt.Errorf("policy for %q: err=%v got %q; want %q", tc.exe, err, got, tc.want)
		}
	}
	value := "//./a/../\"\\<>&/\u00e9\u2028\u2029\U0001f600"
	want := `"//./a/../\"\\<>&/` + "\u00e9\u2028\u2029\U0001f600" + `"`
	if got, err := sbplPath(value); err != nil || got != want {
		return fmt.Errorf("sbplPath(%q) = %q, %v; want %q", value, got, err, want)
	}
	badPaths := []string{"", "rel", `C:\tool`}
	for i := 0; i <= 0x1f; i++ {
		badPaths = append(badPaths, "/a"+string(rune(i))+"b")
	}
	badPaths = append(badPaths, "/a\x7fb")
	for _, value := range badPaths {
		if got, err := sbplPath(value); err == nil {
			return fmt.Errorf("sbplPath accepted %q as %q", value, got)
		}
	}
	for _, tc := range []struct {
		location, exe string
		protected     []string
		build         *goPolicyBuild
	}{
		{"executable", "bad", nil, nil},
		{"protected", "/go", []string{"/ok", "bad"}, nil},
		{"tool", "/go", nil, &goPolicyBuild{[]string{"/ok", "bad"}, "/root", "/mount"}},
		{"goroot", "/go", nil, &goPolicyBuild{nil, "bad", "/mount"}},
		{"mount", "/go", nil, &goPolicyBuild{nil, "/root", "bad"}},
	} {
		if _, err := goPolicy(tc.exe, tc.protected, tc.build); err == nil {
			return fmt.Errorf("policy accepted invalid %s path", tc.location)
		}
	}
	return nil
}

func gateFixtureArgsEnv() error {
	files := []string{"z.go", "main.go", "a.go"}
	wantArgs := []string{"build", "-trimpath", "-p=1", "-buildvcs=false", "-ldflags=-linkmode=internal", "-o", "/bin path", "z.go", "main.go", "a.go"}
	if got := goBuildArgs("/bin path", files); !reflect.DeepEqual(got, wantArgs) {
		return fmt.Errorf("goBuildArgs = %q; want %q", got, wantArgs)
	}
	for _, tc := range []struct {
		size []string
		want string
	}{{nil, "64m"}, {[]string{"64m"}, "64m"}, {[]string{"256m"}, "256m"}} {
		want := []string{"create", "-size", tc.want, "-fs", "HFS+", "-volname", "MaxxingGate", "/disk image"}
		if got := createImageArgs("/disk image", tc.size...); !reflect.DeepEqual(got, want) {
			return fmt.Errorf("createImageArgs with size %q = %q; want %q", tc.size, got, want)
		}
	}
	env := environment("/home", "/temp", "/config")
	base := map[string]string{
		"HOME": "/home", "TMPDIR": "/temp", "XDG_CONFIG_HOME": "/config",
		"OPENSSL_CONF": "/dev/null", "PATH": "/usr/bin:/bin", "LC_ALL": "C",
	}
	if !reflect.DeepEqual(env, base) {
		return fmt.Errorf("environment = %v; want %v", env, base)
	}

	want := map[string]string{
		"PWD": "/source", "GOROOT": "/goroot", "GOPATH": "/scratch/work/gopath", "GOCACHE": "/scratch/work/cache",
		"CGO_ENABLED": "0", "GOTOOLCHAIN": "local", "GOENV": "off", "GO111MODULE": "off",
		"GOWORK": "off", "GOPROXY": "off", "GOSUMDB": "off",
	}
	got := goBuildEnvironment(nil, "/source", "/scratch/./old/../work//", "/goroot")
	if !reflect.DeepEqual(got, want) {
		return fmt.Errorf("goBuildEnvironment with nil input = %v; want %v", got, want)
	}
	for key := range want {
		env[key], base[key] = "old", "old"
	}
	env["CUSTOM"], base["CUSTOM"], want["CUSTOM"] = "keep", "keep", "keep"
	for _, key := range []string{"HOME", "TMPDIR", "XDG_CONFIG_HOME", "OPENSSL_CONF", "PATH", "LC_ALL"} {
		want[key] = base[key]
	}
	got = goBuildEnvironment(env, "/source", "/scratch/./old/../work//", "/goroot")
	if !reflect.DeepEqual(got, want) {
		return fmt.Errorf("goBuildEnvironment with overrides = %v; want %v", got, want)
	}
	got["HOME"] = "changed"
	delete(got, "CUSTOM")
	if !reflect.DeepEqual(env, base) {
		return fmt.Errorf("goBuildEnvironment mutated or aliased its input: %v; want %v", env, base)
	}
	return nil
}

func gateFixtureChecks() error {
	args := []string{"--z", "", "--a", "\u00e9"}
	checks := []queueCheck{{Args: args, ExpectedOutput: " \u00e9\r\n "}, {Args: []string{"last"}, ExpectedOutput: "\r"}}
	steps, err := checkSteps(checks)
	args[0], checks[1].Args[0] = "changed", "changed"
	want := []gateStep{{"check", []string{"--z", "", "--a", "\u00e9"}, []byte(" \u00e9\r\n ")}, {"check", []string{"last"}, []byte("\r")}}
	if err != nil || !reflect.DeepEqual(steps, want) {
		return fmt.Errorf("checkSteps order, copy or text: got %#v, %v; want %#v", steps, err, want)
	}

	argLimit := strings.Repeat("\u00e9", 512)
	outLimit := strings.Repeat("\u00e9", 8192)
	atLimit := make([]queueCheck, 32)
	atLimit[31] = queueCheck{Args: make([]string, 32), ExpectedOutput: outLimit}
	atLimit[31].Args[31] = argLimit
	for _, tc := range []struct {
		name   string
		checks []queueCheck
		ok     bool
	}{
		{"no checks", nil, true},
		{"all limits inclusive", atLimit, true},
		{"33 checks", make([]queueCheck, 33), false},
		{"33 arguments", []queueCheck{{Args: make([]string, 33)}}, false},
		{"1025 argument bytes", []queueCheck{{Args: []string{"ok", argLimit + "a"}}}, false},
		{"16385 output bytes", []queueCheck{{ExpectedOutput: outLimit + "a"}}, false},
		{"argument NUL", []queueCheck{{Args: []string{"a\x00b"}}}, false},
		{"output NUL", []queueCheck{{ExpectedOutput: "a\x00b"}}, false},
		{"argument invalid UTF-8", []queueCheck{{Args: []string{"\xc3"}}}, false},
		{"output invalid UTF-8", []queueCheck{{ExpectedOutput: "\xff"}}, false},
	} {
		got, err := checkSteps(tc.checks)
		if (err == nil) != tc.ok || (tc.ok && len(got) != len(tc.checks)) {
			return fmt.Errorf("checkSteps %s: got %d steps, err=%v; want success=%t", tc.name, len(got), err, tc.ok)
		}
	}
	ok := classifyCommand("", 0)
	for _, tc := range []struct {
		expected, out string
		match         bool
	}{
		{"ok", "ok", true}, {"ok", "ok\n", true}, {"ok", "ok\r\n", true},
		{"", "", true}, {"", "\n", true}, {"", "\r\n", true},
		{"ok\n", "ok\n", true}, {"ok\r", "ok\r", true}, {"ok\r\n", "ok\r\n", true},
		{"ok", "", false}, {"ok", "ok\r", false}, {"ok", "ok\n\n", false},
		{"ok", "ok\r\n\r\n", false}, {"ok\n", "ok\r\n", false}, {"ok\r\n", "ok\n", false},
		{"ok\n", "ok\n\n", false}, {"ok\n", "ok\n\r\n", false},
		{"ok\r", "ok\r\n", false}, {"ok\r", "ok\r\r\n", false},
		{"ok", "ok ", false}, {" ok ", "ok", false}, {" ok ", " ok \n", true},
		{"\u00e9", "e\u0301", false}, {"x\ry", "x\ny", false},
	} {
		result := ok
		result.Stdout = []byte(tc.out)
		if got := matches(gateStep{kind: "check", expected: []byte(tc.expected)}, result); got != tc.match {
			return fmt.Errorf("matches expected %q, stdout %q = %t; want %t", tc.expected, tc.out, got, tc.match)
		}
	}
	stderr := ok
	stderr.Stderr = []byte("\n")
	signal := ok
	signal.Signal = classifyCommand("", syscall.WaitStatus(syscall.SIGTERM)).Signal
	for _, tc := range []struct {
		name   string
		result CommandResult
	}{
		{"stderr", stderr}, {"nonzero code", classifyCommand("", 1<<8)},
		{"non-exit status", classifyCommand("timeout", 0)}, {"signal", signal},
	} {
		tc.result.Stdout = []byte("ok")
		if matches(gateStep{kind: "check", expected: []byte("ok")}, tc.result) {
			return fmt.Errorf("matches accepted %s with matching stdout", tc.name)
		}
	}
	return nil
}

func gateFixtureSources() error {
	const root = "implementations/go/src/Maxxing/"
	const main = root + "main.go"
	sources := map[string][]byte{
		main: nil, root + "z.go": {0xff}, root + "_a.test-x.go": nil, root + "A.go": nil, root + "0.go": nil,
	}
	want := []string{root + "0.go", root + "A.go", root + "_a.test-x.go", main, root + "z.go"}
	if got, err := goSourcePaths(sources); err != nil || !reflect.DeepEqual(got, want) {
		return fmt.Errorf("goSourcePaths ordering: got %q, %v; want %q", got, err, want)
	}
	for _, invalid := range []string{
		"main.go", "/" + main, root + "nested/x.go", root + "../x.go", root + ".x.go", root + "-x.go",
		root + "x.go\n", root + "x.GO", root + "x y.go", root + "x\\y.go", root + "\u00e9.go", root + "Main.go",
	} {
		if _, err := goSourcePaths(map[string][]byte{main: nil, invalid: nil}); err == nil {
			return fmt.Errorf("goSourcePaths accepted invalid or colliding path %q", invalid)
		}
	}
	for _, missing := range []map[string][]byte{nil, {root + "Main.go": nil}} {
		if _, err := goSourcePaths(missing); err == nil {
			return fmt.Errorf("goSourcePaths accepted map lacking exact entry %q: %v", main, missing)
		}
	}
	if _, err := goSourcePaths(map[string][]byte{main: nil, root + "a.go": nil, root + "A.go": nil}); err == nil {
		return errors.New("goSourcePaths accepted two case aliases besides main.go")
	}
	limit := map[string][]byte{main: make([]byte, 256*1024)}
	for i := 0; i < 63; i++ {
		limit[fmt.Sprintf("%sf%02d.go", root, i)] = nil
	}
	if got, err := goSourcePaths(limit); err != nil || len(got) != 64 {
		return fmt.Errorf("goSourcePaths at 64 entries: got %d paths, err=%v", len(got), err)
	}
	limit[root+"extra.go"] = nil
	if _, err := goSourcePaths(limit); err == nil {
		return errors.New("goSourcePaths accepted 65 entries")
	}
	if _, err := goSourcePaths(map[string][]byte{main: make([]byte, 256*1024+1)}); err == nil {
		return errors.New("goSourcePaths accepted source over 256 KiB")
	}
	return nil
}

func gateFixtureProtected() error {
	missing := fmt.Errorf("missing: %w", syscall.ENOENT)
	blocked := fmt.Errorf("blocked: %w", syscall.EACCES)
	for _, tc := range []struct {
		name, input, cwd, resolved string
		calls, want                []string
		err                        error
	}{
		{"relative clean", "../store//./logs/..", "/base/work", "/base/store", []string{"/base/store"}, []string{"/base/store"}, nil},
		{"absolute alias", "//a/../state/.", "/ignored", "/physical", []string{"/state"}, []string{"/state", "/physical"}, nil},
		{"fallback and suffix", "alias/x/y", "/", "/real", []string{"/alias/x/y", "/alias/x", "/alias"}, []string{"/alias/x/y", "/real/x/y"}, nil},
		{"root fallback", "/x/y", "/", "/", []string{"/x/y", "/x", "/"}, []string{"/x/y"}, nil},
		{"root missing", "/x", "/", "", []string{"/x", "/"}, nil, missing},
		{"stop at permission error", "/x/y", "/", "", []string{"/x/y", "/x"}, nil, blocked},
		{"not a directory", "/x/y", "/", "", []string{"/x/y"}, nil, syscall.ENOTDIR},
	} {
		var calls []string
		got, err := protectedPath(tc.input, tc.cwd, func(value string) (string, error) {
			calls = append(calls, value)
			if len(calls) >= len(tc.calls) {
				return tc.resolved, tc.err
			}
			return "", missing
		})
		if err != tc.err || !reflect.DeepEqual(got, tc.want) || !reflect.DeepEqual(calls, tc.calls) {
			return fmt.Errorf("protectedPath %s: paths=%q err=%v calls=%q; want %q, %v, %q", tc.name, got, err, calls, tc.want, tc.err, tc.calls)
		}
	}
	return nil
}

func gateFixtureTrust() error {
	const cellar = "/opt/homebrew/Cellar"
	uid, euid := 502, 501
	admin := []int{20, 80}
	dir := gatePathInfo{isDirectory: true, mode: 0o755}
	exe := gatePathInfo{isFile: true, uid: uid, mode: 0o100}
	special := gatePathInfo{isDirectory: true, uid: euid, gid: 80, mode: 0o40775}
	cases := []struct {
		name, path string
		leaf       bool
		info       gatePathInfo
		real, eff  *int
		groups     []int
		want       bool
	}{
		{"root owner with absent IDs", "/", false, dir, nil, nil, nil, true},
		{"real owner, owner execute alone", "/tool", true, exe, &uid, &euid, nil, true},
		{"real owner, directory needs no execute", "/dir", false, gatePathInfo{isDirectory: true, uid: uid, mode: 0o1644}, &uid, nil, nil, true},
		{"nonroot without real UID", "/tool", true, exe, nil, &uid, nil, false},
		{"wrong real owner", "/tool", true, exe, &euid, &uid, nil, false},
		{"directory as executable", "/tool", true, dir, nil, nil, nil, false},
		{"file as parent", "/tool", false, exe, &uid, nil, nil, false},
		{"neither file nor directory", "/link", false, gatePathInfo{mode: 0o755}, nil, nil, nil, false},
		{"no owner execute", "/tool", true, gatePathInfo{isFile: true, mode: 0o657}, nil, nil, nil, false},
		{"Cellar exception", cellar, false, special, &uid, &euid, admin, true},
		{"Cellar exception without real UID", cellar, false, special, nil, &euid, admin, true},
		{"Cellar without effective UID", cellar, false, special, &euid, nil, admin, false},
		{"Cellar wrong effective UID", cellar, false, special, &euid, &uid, admin, false},
		{"Cellar without group membership", cellar, false, special, &uid, &euid, []int{20}, false},
		{"wrong Cellar path", cellar + "/go", false, special, &uid, &euid, admin, false},
		{"wrong Cellar owner", cellar, false, gatePathInfo{isDirectory: true, gid: 80, mode: 0o775}, &uid, &euid, admin, false},
		{"wrong Cellar GID", cellar, false, gatePathInfo{isDirectory: true, uid: euid, gid: 20, mode: 0o775}, &uid, &euid, admin, false},
		{"Cellar file as parent", cellar, false, gatePathInfo{isFile: true, uid: euid, gid: 80, mode: 0o775}, &uid, &euid, admin, false},
		{"Cellar file as executable", cellar, true, gatePathInfo{isFile: true, uid: euid, gid: 80, mode: 0o775}, &euid, &euid, admin, false},
	}
	for _, tc := range cases {
		if got := trustedPathComponent(tc.path, tc.leaf, tc.info, tc.real, tc.eff, tc.groups); got != tc.want {
			return fmt.Errorf("trustedPathComponent %s = %t; want %t", tc.name, got, tc.want)
		}
	}
	for _, bit := range []uint32{0o4000, 0o2000, 0o002, 0o020} {
		badDir, badExe := dir, exe
		badDir.mode |= bit
		badExe.mode |= bit
		if trustedPathComponent("/", false, badDir, nil, nil, nil) ||
			trustedPathComponent("/tool", true, badExe, &uid, nil, nil) {
			return fmt.Errorf("trustedPathComponent accepted forbidden mode bit %#o outside Cellar", bit)
		}
	}
	for _, mode := range []uint32{0o770, 0o1775, 0o777, 0o2775, 0o4775} {
		info := special
		info.mode = 0o40000 | mode
		if trustedPathComponent(cellar, false, info, &uid, &euid, admin) {
			return fmt.Errorf("trustedPathComponent accepted Cellar near-miss mode %#o", mode)
		}
	}
	return nil
}

func gateFixturePin() error {
	const cellar = "/opt/homebrew/Cellar"
	const leaf = cellar + "/bin/go"
	full := []string{leaf, cellar + "/bin", cellar, "/opt/homebrew", "/opt", "/"}
	failure := errors.New("injected pin failure")
	uid, euid := 502, 501
	for _, tc := range []struct {
		name, physical, badAt, wantErr string
		resolveErr, statErr            error
		statCount                      int
	}{
		{"physical", leaf, "", "", nil, nil, len(full)},
		{"alias", "/real/go", "", "not a physical path", nil, nil, 0},
		{"not exact spelling", cellar + "/bin/./go", "", "not a physical path", nil, nil, 0},
		{"resolver error", "", "", "", failure, nil, 0},
		{"leaf stat error", leaf, leaf, "", nil, failure, 1},
		{"parent stat error", leaf, cellar, "", nil, failure, 3},
		{"root stat error", leaf, "/", "", nil, failure, len(full)},
		{"leaf untrusted", leaf, leaf, leaf, nil, nil, 1},
		{"parent untrusted", leaf, cellar, cellar, nil, nil, 3},
		{"root untrusted", leaf, "/", "component: \"/\"", nil, nil, len(full)},
	} {
		var calls []string
		got, err := pinExecutable(leaf, func(value string) (string, error) {
			calls = append(calls, "resolve:"+value)
			return tc.physical, tc.resolveErr
		}, func(value string) (gatePathInfo, error) {
			calls = append(calls, value)
			switch {
			case value == tc.badAt:
				return gatePathInfo{}, tc.statErr
			case value == leaf:
				return gatePathInfo{isFile: true, uid: uid, mode: 0o100}, nil
			case value == cellar:
				return gatePathInfo{isDirectory: true, uid: euid, gid: 80, mode: 0o775}, nil
			default:
				return gatePathInfo{isDirectory: true, mode: 0o755}, nil
			}
		}, &uid, &euid, []int{80})
		wantCalls := append([]string{"resolve:" + leaf}, full[:tc.statCount]...)
		if !reflect.DeepEqual(calls, wantCalls) {
			return fmt.Errorf("pinExecutable %s: calls=%q; want %q", tc.name, calls, wantCalls)
		}
		switch {
		case tc.resolveErr != nil && err == tc.resolveErr && got == "":
			continue
		case tc.statErr != nil && err == tc.statErr && got == "":
			continue
		case tc.wantErr != "" && err != nil && strings.Contains(err.Error(), tc.wantErr) && got == "":
			continue
		case tc.resolveErr == nil && tc.statErr == nil && tc.wantErr == "" && err == nil && got == leaf:
			continue
		}
		return fmt.Errorf("pinExecutable %s: got %q, err=%v; did not return the expected path or failure", tc.name, got, err)
	}
	return nil
}
