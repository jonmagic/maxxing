package main

import (
	"errors"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"time"
)

func gitPinField(v reflect.Value, names ...string) reflect.Value {
	for _, name := range names {
		for i := 0; i < v.NumField(); i++ {
			if strings.EqualFold(strings.ReplaceAll(v.Type().Field(i).Name, "_", ""), name) {
				return v.Field(i)
			}
		}
	}
	return reflect.Value{}
}

func gitPinOptionFields(o *CommandOptions) [6]reflect.Value {
	v := reflect.ValueOf(o).Elem()
	return [6]reflect.Value{
		gitPinField(v, "argv", "args", "arguments", "command"),
		gitPinField(v, "cwd", "dir", "workdir", "workingDir", "workingDirectory"),
		gitPinField(v, "env", "environment"),
		gitPinField(v, "stdin", "input"),
		gitPinField(v, "timeoutMS", "timeoutMillis", "timeoutMilliseconds", "timeout"),
		gitPinField(v, "maxOutputBytes", "outputCap", "outputLimit", "maxOutput", "outputLimitBytes", "maxBytes"),
	}
}

func gitPinSetNumber(v reflect.Value, n int64) {
	switch v.Kind() {
	case reflect.Uint, reflect.Uint32, reflect.Uint64:
		v.SetUint(uint64(n))
	default:
		v.SetInt(n)
	}
}

func gitPinNumber(v reflect.Value) uint64 {
	switch v.Kind() {
	case reflect.Uint, reflect.Uint32, reflect.Uint64:
		return v.Uint()
	default:
		return uint64(v.Int())
	}
}

func gitPinOptions(argv []string, cwd string, env []string, stdin []byte, millis, cap int) CommandOptions {
	var options CommandOptions
	fields := gitPinOptionFields(&options)
	fields[0].Set(reflect.ValueOf(argv))
	fields[1].SetString(cwd)
	if target := fields[2]; target.Kind() == reflect.Map {
		target.Set(reflect.MakeMapWithSize(target.Type(), len(env)))
		for _, item := range env {
			key, value, _ := strings.Cut(item, "=")
			target.SetMapIndex(reflect.ValueOf(key), reflect.ValueOf(value))
		}
	} else {
		target.Set(reflect.ValueOf(env))
	}
	fields[3].SetBytes(stdin)
	timeout := int64(millis)
	if fields[4].Type() == reflect.TypeOf(time.Duration(0)) {
		timeout *= int64(time.Millisecond)
	}
	gitPinSetNumber(fields[4], timeout)
	gitPinSetNumber(fields[5], int64(cap))
	return options
}

func gitPinResultFields(result *CommandResult) [5]reflect.Value {
	v := reflect.ValueOf(result).Elem()
	status := gitPinField(v, "termination", "status", "commandStatus")
	for i := 0; !status.IsValid() && i < v.NumField(); i++ {
		if v.Field(i).Type() == reflect.TypeOf(CommandStatus("")) {
			status = v.Field(i)
		}
	}
	return [5]reflect.Value{
		status, gitPinField(v, "code", "exitCode", "exitStatus"), gitPinField(v, "signal", "exitSignal"),
		gitPinField(v, "stdout", "output"), gitPinField(v, "stderr", "errorOutput"),
	}
}

func gitPinCapture(result CommandResult, cap int, operation string) ([]byte, error) {
	fields := gitPinResultFields(&result)
	exit := classifyCommand("", 0)
	code := fields[1]
	if code.Kind() == reflect.Pointer {
		code = code.Elem()
	}
	stdout, stderr := fields[3].Bytes(), fields[4].Bytes()
	if fields[0].String() != gitPinResultFields(&exit)[0].String() ||
		!code.IsValid() || gitPinNumber(code) != 0 || !fields[2].IsZero() ||
		len(stderr) != 0 || len(stdout) >= cap {
		return nil, fmt.Errorf("git %s failed (%s; %d stdout bytes, %d stderr bytes)", operation, fields[0].String(), len(stdout), len(stderr))
	}
	return stdout, nil
}

func gitPinIdentity(stat gitStorageStat) [2]uint64 {
	v := reflect.ValueOf(stat)
	return [2]uint64{
		gitPinNumber(gitPinField(v, "dev", "device")),
		gitPinNumber(gitPinField(v, "ino", "inode")),
	}
}

func gitPinTreeFiles(tree gitTree) ([]string, map[string]string) {
	v := reflect.ValueOf(tree)
	entryType := reflect.TypeOf(gitTreeEntry{})
	blobs := make(map[string]string)
	var paths []string
	add := func(path string, entry reflect.Value) {
		if gitPinField(entry, "mode").String() != "40000" {
			blobs[path] = gitPinField(entry, "id", "oid", "objectID").String()
		}
	}
	for i := 0; i < v.NumField(); i++ {
		field := v.Field(i)
		switch {
		case field.Kind() == reflect.Map && field.Type().Key().Kind() == reflect.String && field.Type().Elem() == entryType:
			iter := field.MapRange()
			for iter.Next() {
				add(iter.Key().String(), iter.Value())
			}
		case field.Kind() == reflect.Slice && field.Type().Elem() == entryType:
			for j := 0; j < field.Len(); j++ {
				entry := field.Index(j)
				if path := gitPinField(entry, "path", "name"); path.IsValid() {
					add(path.String(), entry)
				}
			}
		case field.Kind() == reflect.Slice && field.Type().Elem().Kind() == reflect.String:
			paths = make([]string, field.Len())
			for j := range paths {
				paths[j] = field.Index(j).String()
			}
		}
	}
	regular := make([]string, 0, len(blobs))
	for _, path := range paths {
		if _, ok := blobs[path]; ok {
			regular = append(regular, path)
		}
	}
	if len(regular) != len(blobs) {
		// The slash in each full path preserves Git's directory ordering.
		regular = regular[:0]
		for path := range blobs {
			regular = append(regular, path)
		}
		sort.Strings(regular)
	}
	return regular, blobs
}

func pinCheckExpected() map[string]string {
	return map[string]string{"Goal-Id": "A._-" + strings.Repeat("z", 252), "Ambition-Id": "9", "Contract-Hash": strings.Repeat("af", 32)}
}

func pinCheckTrailers() []byte {
	e := pinCheckExpected()
	return []byte(fmt.Sprintf("Goal-Id: %s\nAmbition-Id: %s\nContract-Hash: %s\n", e["Goal-Id"], e["Ambition-Id"], e["Contract-Hash"]))
}

func (f *pinCheckFS) visit(o pinCheckObject, trailers []byte) {
	f.object(o)
	f.gate()
	f.command(o.message, trailers, "interpret-trailers", "--parse", "--no-divider")
	f.gate()
}

func (f *pinCheckFS) complete(p *pinnedGit, label string, expected map[string]string, match bool, want string) error {
	got, err := p.completed(expected)
	if check := f.finish(label, err, want); check != nil {
		return check
	}
	if got != match {
		return fmt.Errorf("%s: completion = %t, want %t", label, got, match)
	}
	return nil
}

func pinCheckHistory() error {
	tree := pinCheckObjectOf("tree", nil)
	leaf := pinCheckCommit(tree.id, 0)
	left := pinCheckCommit(tree.id, 0, leaf.id)
	right := pinCheckCommit(tree.id, 0, leaf.id, leaf.id)
	tip := pinCheckCommit(tree.id, 0, left.id, right.id, left.id)
	f := newPinCheck(tip.id, pinCheckConfig)
	f.planPin(tip, tree)
	p, err := f.pin(stPath(""))
	if err := f.finish("pin history graph", err, ""); err != nil {
		return err
	}
	for _, tc := range []struct{ key, value string }{
		{"Goal-Id", ""}, {"Goal-Id", ".a"}, {"Goal-Id", "a/b"}, {"Goal-Id", strings.Repeat("a", 257)},
		{"Ambition-Id", "-a"}, {"Ambition-Id", "a b"}, {"Ambition-Id", "a\xc3\xa9"},
		{"Contract-Hash", strings.Repeat("a", 63)}, {"Contract-Hash", strings.Repeat("A", 64)}, {"Contract-Hash", strings.Repeat("g", 64)},
	} {
		expected := pinCheckExpected()
		expected[tc.key] = tc.value
		if err := f.complete(p, "invalid "+tc.key, expected, false, "invalid contract trailer"); err != nil {
			return err
		}
	}
	f.ref, f.description = "pin-new-tip", "present"
	f.backing.put(f.ref, false, leaf.id+"\n")
	for _, tc := range []struct {
		label string
		match int
		visit []pinCheckObject
	}{
		{"early match", 0, []pinCheckObject{tip}},
		{"breadth-first ancestor match", 3, []pinCheckObject{tip, left, right, leaf}},
		{"exhausted history without duplicate visits", -1, []pinCheckObject{tip, left, right, leaf}},
	} {
		f.gate()
		for i, o := range tc.visit {
			var block []byte
			if i == tc.match {
				block = pinCheckTrailers()
			}
			f.visit(o, block)
		}
		if err := f.complete(p, tc.label, pinCheckExpected(), tc.match >= 0, ""); err != nil {
			return err
		}
	}
	for _, stage := range []string{"commit", "trailers"} {
		f.description = ""
		f.gate()
		step := f.object(tip)
		if stage == "trailers" {
			f.gate()
			step = f.command(tip.message, pinCheckTrailers(), "interpret-trailers", "--parse", "--no-divider")
		}
		step.change = f.change
		f.gate()
		if err := f.complete(p, "history checkpoint after "+stage, pinCheckExpected(), false, "verified read"); err != nil {
			return err
		}
	}
	f.gate()
	f.object(tip).out = []byte("forged commit")
	if err := f.complete(p, "history authentication", pinCheckExpected(), false, "hash mismatch"); err != nil {
		return err
	}
	f.gate()
	f.object(tip)
	f.gate()
	f.command(tip.message, []byte("Goal-Id: incomplete"), "interpret-trailers", "--parse", "--no-divider")
	return f.complete(p, "canonical trailer parsing", pinCheckExpected(), false, "trailer")
}

func pinCheckHistoryLimits() error {
	tree := pinCheckObjectOf("tree", nil)
	for _, tc := range []struct {
		label string
		count int
		sizes []int
	}{
		{"history commit limit", 4097, nil},
		{"history byte limit", 6, []int{8387584, 8387584, 8387584, 8387584, 4096, 0}},
	} {
		chain := make([]pinCheckObject, tc.count)
		var parent []string
		for i := len(chain) - 1; i >= 0; i-- {
			size := 0
			if tc.sizes != nil {
				size = tc.sizes[i]
			}
			chain[i] = pinCheckCommit(tree.id, size, parent...)
			parent = []string{chain[i].id}
		}
		f := newPinCheck(chain[0].id, pinCheckConfig)
		f.planPin(chain[0], tree)
		p, err := f.pin(stPath(""))
		if err := f.finish("pin for "+tc.label, err, ""); err != nil {
			return err
		}
		if p == nil {
			return errors.New("history limit pin returned nil")
		}
		f.gate()
		for _, o := range chain[:len(chain)-1] {
			f.visit(o, nil)
		}
		if tc.sizes != nil {
			f.object(chain[len(chain)-1])
		}
		if err := f.complete(p, tc.label, pinCheckExpected(), false, tc.label); err != nil {
			return err
		}
	}
	return nil
}
