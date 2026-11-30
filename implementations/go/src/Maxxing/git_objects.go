package main

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	gitTreeByteCap = 8388608
	gitByteBudget  = 33554432
	gitTreeLimit   = 4096
	gitEntryLimit  = 50000
	gitDepthLimit  = 64
	gitPathLimit   = 4096
	gitGoRoot      = "implementations/go/src/Maxxing/"
	gitMainRef     = "refs/heads/main"
	gitZeroID      = "0000000000000000000000000000000000000000"
)

var (
	gitGoRootParts = strings.Split(strings.TrimSuffix(gitGoRoot, "/"), "/")
	gitTrailerKeys = [...]string{"Goal-Id", "Ambition-Id", "Contract-Hash"}
	gitTrailerID   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$`)
	gitPackHeader  = regexp.MustCompile(`^# pack-refs with:( peeled| fully-peeled| sorted)* ?$`)
)

func gitLowerHex(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func gitFold(s string) string {
	for i := 0; i < len(s); i++ {
		if s[i] >= 'A' && s[i] <= 'Z' {
			folded := []byte(s)
			for j := i; j < len(folded); j++ {
				if folded[j] >= 'A' && folded[j] <= 'Z' {
					folded[j] += 'a' - 'A'
				}
			}
			return string(folded)
		}
	}
	return s
}

func oid(id string) error {
	if !gitLowerHex(id, 40) || id == gitZeroID {
		return errors.New("invalid SHA-1 object ID")
	}
	return nil
}

func digest(kind string, body []byte) string {
	h := sha1.New()
	h.Write([]byte(kind + " " + strconv.Itoa(len(body)) + "\x00"))
	h.Write(body)
	return hex.EncodeToString(h.Sum(nil))
}

func authenticate(kind, id string, body []byte) ([]byte, error) {
	if err := oid(id); err != nil {
		return nil, err
	}
	if digest(kind, body) != id {
		return nil, fmt.Errorf("%s object hash mismatch", kind)
	}
	return body, nil
}

func gitModeOkay(mode string) bool {
	return mode == "40000" || mode == "100644" || mode == "100755"
}

func gitGoSourcePath(path string) bool {
	return len(path) <= 256 && strings.HasPrefix(path, gitGoRoot) &&
		goSourceName.MatchString(path[len(gitGoRoot):])
}

func checkPath(path, mode string) error {
	if !gitModeOkay(mode) {
		return fmt.Errorf("unsupported tree mode %q", mode)
	}
	for i := 0; i < len(path); i++ {
		if path[i] < 0x20 || path[i] > 0x7e {
			return fmt.Errorf("non-printable ASCII tree path %q", path)
		}
	}
	parts := strings.Split(path, "/")
	if len(parts) > gitDepthLimit {
		return fmt.Errorf("too many components in tree path %q", path)
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || gitFold(part) == ".git" {
			return fmt.Errorf("invalid tree path %q", path)
		}
	}
	for i, want := range gitGoRootParts {
		if i >= len(parts) || gitFold(parts[i]) != gitFold(want) {
			break
		}
		if parts[i] != want || (len(parts) == i+1 && mode != "40000") {
			return fmt.Errorf("aliased or non-directory Go source root %q", path)
		}
	}
	if strings.HasPrefix(path, gitGoRoot) &&
		(mode == "40000" || (!gitGoSourcePath(path) && path != gitGoRoot+"AGENTS.md")) {
		return fmt.Errorf("invalid Go source entry %q", path)
	}
	return nil
}

func editPath(path string) error {
	if !gitGoSourcePath(path) || strings.Contains(gitFold(path[len(gitGoRoot):]), "fixture") {
		return fmt.Errorf("protected or out-of-scope Go edit path %q", path)
	}
	return nil
}

type gitTreeEntry struct {
	mode string
	id   string
}

type gitTree struct {
	entries map[string]gitTreeEntry
	order   []string
}

func gitCharge(remaining *int, n int) error {
	if n > *remaining {
		return errors.New("tree object-byte budget exceeded")
	}
	*remaining -= n
	return nil
}

func treeEntries(root string, read func(string) ([]byte, error), remaining *int) (gitTree, error) {
	tree := gitTree{entries: make(map[string]gitTreeEntry)}
	spellings := make(map[string]struct{})
	trees, pathBytes := 0, 0
	var visit func(id, prefix string, depth int) error
	visit = func(id, prefix string, depth int) error {
		trees++
		if depth > gitDepthLimit || trees > gitTreeLimit {
			return errors.New("tree traversal limit exceeded")
		}
		if err := oid(id); err != nil {
			return err
		}
		body, err := read(id)
		if err != nil {
			return err
		}
		if len(body) >= gitTreeByteCap {
			return errors.New("tree body byte limit exceeded")
		}
		if err := gitCharge(remaining, len(body)); err != nil {
			return err
		}
		body, err = authenticate("tree", id, body)
		if err != nil {
			return err
		}
		if depth == gitDepthLimit && len(body) != 0 {
			return errors.New("tree at depth 64 must be empty")
		}
		var previous string
		for len(body) != 0 {
			if len(tree.order) >= gitEntryLimit {
				return errors.New("tree entry limit exceeded")
			}
			space := bytes.IndexByte(body, ' ')
			if space != 5 && space != 6 {
				return errors.New("invalid tree mode framing")
			}
			mode := string(body[:space])
			if !gitModeOkay(mode) {
				return fmt.Errorf("unsupported tree mode %q", mode)
			}
			body = body[space+1:]
			end := bytes.IndexByte(body, 0)
			if end < 1 || end > 255 || len(body)-end < 21 {
				return errors.New("invalid or truncated tree record")
			}
			if bytes.IndexByte(body[:end], '/') >= 0 {
				return errors.New("slash in tree component")
			}
			name := string(body[:end])
			key := name
			if mode == "40000" {
				key += "/"
			}
			// Go compares strings lexicographically by unsigned bytes.
			if previous >= key {
				return errors.New("unordered or duplicate tree entry")
			}
			previous = key
			pathLen := len(prefix) + len(name)
			pathBytes += pathLen
			if pathLen > gitPathLimit || pathBytes > gitByteBudget {
				return errors.New("tree path byte limit exceeded")
			}
			path := prefix + name
			if err := checkPath(path, mode); err != nil {
				return err
			}
			folded := gitFold(path)
			if _, exists := spellings[folded]; exists {
				return fmt.Errorf("case collision at tree path %q", path)
			}
			spellings[folded] = struct{}{}
			child := hex.EncodeToString(body[end+1 : end+21])
			if err := oid(child); err != nil {
				return err
			}
			tree.entries[path] = gitTreeEntry{mode: mode, id: child}
			tree.order = append(tree.order, path)
			body = body[end+21:]
			if mode == "40000" {
				if err := visit(child, path+"/", depth+1); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := visit(root, "", 0); err != nil {
		return gitTree{}, err
	}
	return tree, nil
}

func verifyTreeLeaves(tree gitTree, read func(string) ([]byte, error), remaining *int) error {
	verified := make(map[string]struct{})
	for _, path := range tree.order {
		entry := tree.entries[path]
		if entry.mode == "40000" {
			continue
		}
		if _, seen := verified[entry.id]; seen {
			continue
		}
		body, err := read(entry.id)
		if err != nil {
			return err
		}
		body, err = authenticate("blob", entry.id, body)
		if err != nil {
			return err
		}
		if err := gitCharge(remaining, len(body)); err != nil {
			return err
		}
		verified[entry.id] = struct{}{}
	}
	return nil
}

func commitBody(body []byte) (tree string, parents []string, message []byte, err error) {
	end := bytes.Index(body, []byte("\n\n"))
	if end < 1 || end > 65536 || bytes.IndexByte(body, 0) >= 0 {
		return "", nil, nil, errors.New("invalid commit body framing")
	}
	lines := strings.Split(string(body[:end]), "\n")
	if !strings.HasPrefix(lines[0], "tree ") {
		return "", nil, nil, errors.New("missing commit tree")
	}
	tree = lines[0][len("tree "):]
	if err := oid(tree); err != nil {
		return "", nil, nil, fmt.Errorf("commit tree: %w", err)
	}
	i := 1
	for i < len(lines) && strings.HasPrefix(lines[i], "parent ") {
		if len(parents) == 64 {
			return "", nil, nil, errors.New("too many commit parents")
		}
		id := lines[i][len("parent "):]
		if err := oid(id); err != nil {
			return "", nil, nil, fmt.Errorf("commit parent: %w", err)
		}
		parents = append(parents, id)
		i++
	}
	if i+1 >= len(lines) || !strings.HasPrefix(lines[i], "author ") ||
		!strings.HasPrefix(lines[i+1], "committer ") {
		return "", nil, nil, errors.New("invalid commit identities")
	}
	for _, line := range lines[i+2:] {
		for _, prefix := range [...]string{"tree ", "parent ", "author ", "committer "} {
			if strings.HasPrefix(line, prefix) {
				return "", nil, nil, fmt.Errorf("unexpected later commit header %q", prefix)
			}
		}
	}
	return tree, parents, body[end+2:], nil
}

func trailerMatch(block []byte, expected map[string]string) (bool, error) {
	if len(block) == 0 {
		return false, nil
	}
	if block[len(block)-1] != '\n' || bytes.IndexByte(block, 0) >= 0 || !utf8.Valid(block) {
		return false, errors.New("invalid canonical trailer framing")
	}
	var found [len(gitTrailerKeys)]bool
	matches := true
	for _, line := range strings.Split(string(block[:len(block)-1]), "\n") {
		name, rest, ok := strings.Cut(line, ":")
		if !ok || name == "" || !strings.HasPrefix(rest, " ") {
			return false, errors.New("invalid canonical trailer line")
		}
		value := rest[1:]
		for i, key := range gitTrailerKeys {
			if gitFold(name) != gitFold(key) {
				continue
			}
			valid := gitTrailerID.MatchString(value)
			if key == "Contract-Hash" {
				valid = gitLowerHex(value, 64)
			}
			if name != key || found[i] || !valid || value != expected[key] {
				matches = false
			}
			found[i] = true
			break
		}
	}
	for _, present := range found {
		matches = matches && present
	}
	return matches, nil
}

func configOkay(data []byte) error {
	seen := make(map[string]bool)
	for len(data) != 0 {
		end := bytes.IndexByte(data, 0)
		if end < 1 || end > 1024 {
			return errors.New("invalid Git configuration record length or terminator")
		}
		key, value, ok := strings.Cut(string(data[:end]), "\n")
		if !ok || key == "" || strings.Contains(value, "\n") {
			return errors.New("invalid Git configuration record framing")
		}
		if seen[key] {
			return fmt.Errorf("duplicate Git configuration key %q", key)
		}
		var valid bool
		switch key {
		case "core.repositoryformatversion":
			valid = value == "0" || value == "1"
		case "core.bare":
			valid = value == "true"
		case "core.filemode", "core.ignorecase", "core.precomposeunicode":
			valid = value == "true" || value == "false"
		case "core.logallrefupdates":
			valid = value == "false"
		case "extensions.objectformat":
			valid = value == "sha1"
		default:
			return fmt.Errorf("unknown Git configuration key %q", key)
		}
		if !valid {
			return fmt.Errorf("invalid Git configuration value for %q", key)
		}
		seen[key] = true
		data = data[end+1:]
	}
	if !seen["core.repositoryformatversion"] || !seen["core.bare"] {
		return errors.New("missing bare repository configuration")
	}
	return nil
}

func packedRefs(data []byte) (string, error) {
	if len(data) == 0 || len(data) > 512 || data[len(data)-1] != '\n' {
		return "", errors.New("invalid packed refs size or terminator")
	}
	lines := strings.Split(string(data[:len(data)-1]), "\n")
	if strings.HasPrefix(lines[0], "#") {
		if !gitPackHeader.MatchString(lines[0]) {
			return "", errors.New("invalid packed refs header")
		}
		lines = lines[1:]
	}
	if len(lines) == 0 {
		return "", nil
	}
	if len(lines) != 1 || len(lines[0]) != 41+len(gitMainRef) || lines[0][40:] != " "+gitMainRef {
		return "", errors.New("unexpected packed ref record")
	}
	id := lines[0][:40]
	if err := oid(id); err != nil {
		return "", err
	}
	return id, nil
}

func bucketName(name string) bool {
	return name == "info" || name == "pack" || gitLowerHex(name, 2)
}

func memberName(bucket, name string) bool {
	if bucket != "pack" {
		return gitLowerHex(bucket, 2) && gitLowerHex(name, 38)
	}
	if !strings.HasPrefix(name, "pack-") || len(name) < 45 || !gitLowerHex(name[5:45], 40) {
		return false
	}
	switch name[45:] {
	case ".pack", ".idx", ".rev":
		return true
	}
	return false
}

func patchArgs(before, after string) []string {
	return []string{
		"diff-tree", "-r", "-p", "--binary", "--full-index", "--no-renames",
		"--no-ext-diff", "--no-textconv", "--no-color", "--no-commit-id",
		"--src-prefix=a/", "--dst-prefix=b/", "--diff-algorithm=myers", before, after, "--",
	}
}

func goGitObjectsFixture() error {
	for _, check := range []struct {
		name string
		run  func() error
	}{
		{"object authentication", gitFixtureHashes},
		{"path policy", gitFixturePaths},
		{"tree and blob reads", gitFixtureReads},
		{"tree record grammar", gitFixtureRecords},
		{"tree boundaries", gitFixtureLimits},
		{"commit grammar", gitFixtureCommits},
		{"trailer grammar", gitFixtureTrailers},
		{"configuration grammar", gitFixtureConfig},
		{"packed ref grammar", gitFixturePacked},
		{"storage names and diff arguments", gitFixtureNamesAndArgs},
	} {
		if err := check.run(); err != nil {
			return fmt.Errorf("%s: %w", check.name, err)
		}
	}
	return nil
}

func gitFixtureReject(label string, err error, detail string) error {
	if err == nil || !strings.Contains(err.Error(), detail) {
		return fmt.Errorf("%s: want error containing %q, got %v", label, detail, err)
	}
	return nil
}

func gitFixtureHashes() error {
	const commit = "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor A\ncommitter C\n\ntext\n"
	const binary = "\x00\xff\n1234567"
	// Literal SHA-1 preimages fix the byte counts independently of digest.
	known := func(preimage string) string {
		sum := sha1.Sum([]byte(preimage))
		return hex.EncodeToString(sum[:])
	}
	for _, tc := range []struct{ kind, body, id string }{
		{"blob", "hello\n", "ce013625030ba8dba906f756967f9e9ca394464a"},
		{"tree", "", "4b825dc642cb6eb9a060e54bf8d69288fbee4904"},
		{"commit", commit, known("commit 73\x00" + commit)},
		{"blob", binary, known("blob 10\x00" + binary)},
		{"tree", binary, known("tree 10\x00" + binary)},
		{"commit", binary, known("commit 10\x00" + binary)},
	} {
		body := []byte(tc.body)
		if got := digest(tc.kind, body); got != tc.id {
			return fmt.Errorf("%s digest of %q: got %s, want %s", tc.kind, body, got, tc.id)
		}
		if got, err := authenticate(tc.kind, tc.id, body); err != nil || !bytes.Equal(got, body) {
			return fmt.Errorf("%s did not return its authenticated body: %v", tc.kind, err)
		}
		tampered := append([]byte(nil), body...)
		if len(tampered) == 0 {
			tampered = []byte{0}
		} else {
			tampered[0] ^= 1
		}
		if got, err := authenticate(tc.kind, tc.id, tampered); got != nil || err == nil {
			return fmt.Errorf("%s exposed tampered bytes: %v", tc.kind, err)
		}
	}
	for _, id := range []string{
		"0123456789abcdef0123456789abcdef0123456a", strings.Repeat("0", 39) + "1",
	} {
		if err := oid(id); err != nil {
			return fmt.Errorf("rejected valid ID %q: %w", id, err)
		}
	}
	for _, id := range []string{
		"", gitZeroID, strings.Repeat("a", 39), "0123456789abcdef0123456789abcdef01234567a",
		strings.Repeat("a", 39) + "F", strings.Repeat("a", 39) + "g",
		strings.Repeat("a", 39) + "\n", strings.Repeat("a", 38) + "\xc3\xa9",
	} {
		if err := gitFixtureReject(fmt.Sprintf("ID %q", id), oid(id), "invalid SHA-1"); err != nil {
			return err
		}
		if body, err := authenticate("blob", id, []byte("hello\n")); body != nil || err == nil || !strings.Contains(err.Error(), "invalid SHA-1") {
			return fmt.Errorf("authentication did not reject invalid ID %q: %v", id, err)
		}
	}
	return nil
}

func gitFixturePaths() error {
	long := gitGoRoot + strings.Repeat("a", 256-len(gitGoRoot)-len(".go")) + ".go"
	for _, path := range []string{
		" ~", "other/.gitkeep", strings.Repeat("p/", 63) + "f",
		"implementations/typescript/SRC/maxxing/deep/file.txt", "else/Go/src/maxxing",
		"implementations/go/else/maxxing", "implementations/else/src/maxxing",
		gitGoRoot + "AGENTS.md", gitGoRoot + "main.go", gitGoRoot + "AdapterFiXtUrE.go",
		gitGoRoot + "_-a.B.0.go", gitGoRoot + "9.go", long,
	} {
		for _, mode := range []string{"100644", "100755"} {
			if err := checkPath(path, mode); err != nil {
				return fmt.Errorf("rejected %s path %q: %w", mode, path, err)
			}
		}
	}
	for i := range gitGoRootParts {
		prefix := strings.Join(gitGoRootParts[:i+1], "/")
		if err := checkPath(prefix, "40000"); err != nil {
			return fmt.Errorf("rejected source directory %q: %w", prefix, err)
		}
		for _, mode := range []string{"100644", "100755"} {
			if err := gitFixtureReject(prefix+" as "+mode, checkPath(prefix, mode), "non-directory Go source root"); err != nil {
				return err
			}
		}
		alias := append([]string(nil), gitGoRootParts...)
		part := alias[i]
		alias[i] = strings.ToUpper(part)
		for _, path := range []string{strings.Join(alias[:i+1], "/"), strings.Join(alias, "/") + "/a.go"} {
			if err := gitFixtureReject(path, checkPath(path, "40000"), "aliased"); err != nil {
				return err
			}
		}
	}
	for _, path := range []string{
		"", "/a", "a/", "a//b", ".", "a/../b", "a/.GiT/b", ".git",
		"a\x1f", "a\x7f", "a\nb", "caf\xc3\xa9", "a\xff",
		strings.Repeat("p/", 64) + "f",
		gitGoRoot + "agents.md", gitGoRoot + "AGENTS.MD", gitGoRoot + "readme.md",
		gitGoRoot + "nested/AGENTS.md", gitGoRoot + "nested/a.go", gitGoRoot + "x.GO",
		gitGoRoot + ".a.go", gitGoRoot + "-a.go", gitGoRoot + ".go", gitGoRoot + "a b.go",
		strings.TrimSuffix(long, ".go") + "z.go",
	} {
		if err := gitFixtureReject(fmt.Sprintf("path %q", path), checkPath(path, "100644"), ""); err != nil {
			return err
		}
	}
	for _, path := range []string{gitGoRoot + "main.go", gitGoRoot + "AGENTS.md", gitGoRoot + "nested"} {
		if err := gitFixtureReject(path+" as directory", checkPath(path, "40000"), "invalid Go source entry"); err != nil {
			return err
		}
	}
	for _, mode := range []string{"", "040000", "100664", "120000", "160000"} {
		if err := gitFixtureReject("mode "+mode, checkPath("elsewhere", mode), "unsupported tree mode"); err != nil {
			return err
		}
	}
	for _, path := range []string{gitGoRoot + "main.go", gitGoRoot + "_a.go", gitGoRoot + "Fixtur.go", long} {
		if err := editPath(path); err != nil {
			return fmt.Errorf("rejected edit of %q: %w", path, err)
		}
	}
	for _, path := range []string{
		"main.go", "implementations/typescript/src/Maxxing/a.go", "implementations/go/src/maxxing/a.go",
		gitGoRoot + "AGENTS.md", gitGoRoot + "fixture.go", gitGoRoot + "preFiXtUrEpost.go",
		gitGoRoot + "nested/a.go", gitGoRoot + "../a.go", gitGoRoot + "x.GO",
		strings.TrimSuffix(long, ".go") + "z.go",
	} {
		if err := gitFixtureReject("edit "+path, editPath(path), "out-of-scope"); err != nil {
			return err
		}
	}
	return nil
}

var gitFixtureReadError = errors.New("fixture object unavailable")

type gitFixtureStore struct {
	objects map[string][]byte
	calls   []string
}

func (s *gitFixtureStore) add(kind string, data []byte) string {
	id := digest(kind, data)
	if s.objects == nil {
		s.objects = make(map[string][]byte)
	}
	s.objects[id] = data
	return id
}

func (s *gitFixtureStore) read(id string) ([]byte, error) {
	s.calls = append(s.calls, id)
	if body, ok := s.objects[id]; ok {
		return body, nil
	}
	return nil, gitFixtureReadError
}

func gitFixtureRecord(mode, name, id string) []byte {
	raw, err := hex.DecodeString(id)
	if err != nil || len(raw) != 20 {
		panic("invalid fixture tree record ID")
	}
	return append([]byte(mode+" "+name+"\x00"), raw...)
}

func (s *gitFixtureStore) nest(parts []string, body []byte) string {
	id := s.add("tree", body)
	for i := len(parts) - 1; i >= 0; i-- {
		id = s.add("tree", gitFixtureRecord("40000", parts[i], id))
	}
	return id
}

func gitFixtureReads() error {
	var store gitFixtureStore
	small := []byte("a\x00\xff\n")
	smallID := store.add("blob", small)
	const placeholder = "1111111111111111111111111111111111111111"
	childLength := len(gitFixtureRecord("100755", "x", placeholder)) + len(gitFixtureRecord("100644", "z", smallID))
	rootBody := func(first, child string) []byte {
		body := gitFixtureRecord("100644", first, smallID)
		body = append(body, gitFixtureRecord("40000", "a", child)...)
		return append(body, gitFixtureRecord("40000", "a0", child)...)
	}
	rootLength := len(rootBody("a.b", placeholder))
	large := make([]byte, 33554432-rootLength-2*childLength-len(small))
	large[len(large)-1] = 0xff
	largeID := store.add("blob", large)
	childBody := append(gitFixtureRecord("100755", "x", largeID), gitFixtureRecord("100644", "z", smallID)...)
	childID := store.add("tree", childBody)
	root := store.add("tree", rootBody("a.b", childID))
	wantCalls := []string{root, childID, childID}
	wantTree := gitTree{
		entries: map[string]gitTreeEntry{
			"a.b":  {"100644", smallID},
			"a":    {"40000", childID},
			"a/x":  {"100755", largeID},
			"a/z":  {"100644", smallID},
			"a0":   {"40000", childID},
			"a0/x": {"100755", largeID},
			"a0/z": {"100644", smallID},
		},
		order: []string{"a.b", "a", "a/x", "a/z", "a0", "a0/x", "a0/z"},
	}
	remaining := 33554432
	tree, err := treeEntries(root, store.read, &remaining)
	if err != nil {
		return fmt.Errorf("valid repeated subtree: %w", err)
	}
	if !reflect.DeepEqual(tree, wantTree) {
		return fmt.Errorf("want depth-first tree %v, got %v", wantTree, tree)
	}
	if remaining != len(large)+len(small) || !reflect.DeepEqual(store.calls, wantCalls) {
		return fmt.Errorf("repeated tree visits: calls=%v remaining=%d", store.calls, remaining)
	}
	store.calls = nil
	wantBlobs := []string{smallID, largeID}
	if err := verifyTreeLeaves(tree, store.read, &remaining); err != nil || remaining != 0 || !reflect.DeepEqual(store.calls, wantBlobs) {
		return fmt.Errorf("exact shared budget and ordered deduplicated blob reads: calls=%v remaining=%d error=%v", store.calls, remaining, err)
	}
	longerRoot := store.add("tree", rootBody("a.bb", childID))
	remaining = 33554432
	tree, err = treeEntries(longerRoot, store.read, &remaining)
	if err != nil {
		return fmt.Errorf("one-byte-over shared budget setup: %w", err)
	}
	store.calls = nil
	if err := gitFixtureReject("shared budget exceeds 33554432 by one", verifyTreeLeaves(tree, store.read, &remaining), "object-byte budget"); err != nil {
		return err
	}
	if !reflect.DeepEqual(store.calls, wantBlobs) || remaining != len(large)-1 {
		return fmt.Errorf("over-budget blob reads: calls=%v remaining=%d", store.calls, remaining)
	}
	for _, delta := range []int{0, -1} {
		remaining = rootLength + 2*childLength + delta
		store.calls = nil
		_, err := treeEntries(root, store.read, &remaining)
		if !reflect.DeepEqual(store.calls, wantCalls) {
			return fmt.Errorf("tree-only budget delta %d: calls=%v", delta, store.calls)
		}
		if delta == 0 {
			if err != nil || remaining != 0 {
				return fmt.Errorf("exact tree-only budget: remaining=%d error=%v", remaining, err)
			}
		} else if err := gitFixtureReject("tree-only budget exceeded on second visit", err, "object-byte budget"); err != nil {
			return err
		}
	}
	remaining = 33554432
	for _, id := range []string{gitZeroID, strings.ToUpper(root), root[:39]} {
		store.calls = nil
		_, err := treeEntries(id, store.read, &remaining)
		if err := gitFixtureReject("invalid root ID before read", err, "invalid SHA-1"); err != nil {
			return err
		}
		if len(store.calls) != 0 || remaining != 33554432 {
			return fmt.Errorf("invalid root %q read or charged: calls=%v remaining=%d", id, store.calls, remaining)
		}
	}
	store.calls = nil
	if _, err := treeEntries(placeholder, store.read, &remaining); !errors.Is(err, gitFixtureReadError) || !reflect.DeepEqual(store.calls, []string{placeholder}) {
		return fmt.Errorf("root read error not propagated: calls=%v error=%v", store.calls, err)
	}
	delete(store.objects, childID)
	store.calls = nil
	if _, err := treeEntries(root, store.read, &remaining); !errors.Is(err, gitFixtureReadError) || !reflect.DeepEqual(store.calls, wantCalls[:2]) {
		return fmt.Errorf("subtree read error not propagated: calls=%v error=%v", store.calls, err)
	}
	store.objects[childID] = append([]byte(nil), childBody...)
	store.objects[childID][7] = 'y'
	store.calls = nil
	_, err = treeEntries(root, store.read, &remaining)
	if err := gitFixtureReject("tampered subtree", err, "tree object hash mismatch"); err != nil {
		return err
	}
	if !reflect.DeepEqual(store.calls, wantCalls[:2]) {
		return fmt.Errorf("tampered subtree did not stop traversal: calls=%v", store.calls)
	}
	store.objects[root] = childBody
	_, err = treeEntries(root, store.read, &remaining)
	if err := gitFixtureReject("tampered root", err, "tree object hash mismatch"); err != nil {
		return err
	}
	delete(store.objects, smallID)
	store.calls = nil
	if err := verifyTreeLeaves(wantTree, store.read, &remaining); !errors.Is(err, gitFixtureReadError) || !reflect.DeepEqual(store.calls, wantBlobs[:1]) {
		return fmt.Errorf("blob read error not propagated: calls=%v error=%v", store.calls, err)
	}
	store.objects[smallID] = []byte("bad!")
	store.calls = nil
	unspent := remaining
	if err := gitFixtureReject("tampered blob", verifyTreeLeaves(wantTree, store.read, &remaining), "blob object hash mismatch"); err != nil {
		return err
	}
	if !reflect.DeepEqual(store.calls, wantBlobs[:1]) || remaining != unspent {
		return fmt.Errorf("unauthenticated blob read past failure or charged: calls=%v remaining=%d", store.calls, remaining)
	}
	emptyID := store.add("blob", nil)
	emptyTree := gitTree{entries: map[string]gitTreeEntry{"empty": {"100644", emptyID}}, order: []string{"empty"}}
	remaining = 0
	store.calls = nil
	if err := verifyTreeLeaves(emptyTree, store.read, &remaining); err != nil || remaining != 0 || !reflect.DeepEqual(store.calls, []string{emptyID}) {
		return fmt.Errorf("empty blob with exhausted budget: calls=%v remaining=%d error=%v", store.calls, remaining, err)
	}
	return nil
}

func gitFixtureRecords() error {
	var store gitFixtureStore
	leaf := store.add("blob", []byte("fixture"))
	empty := store.add("tree", nil)
	file := func(name string) []byte { return gitFixtureRecord("100644", name, leaf) }
	dir := func(name string) []byte { return gitFixtureRecord("40000", name, empty) }
	good := file("x")
	for _, tc := range []struct {
		label, detail string
		body          []byte
	}{
		{"missing space", "mode framing", []byte("100644")},
		{"short mode", "mode framing", gitFixtureRecord("644", "x", leaf)},
		{"long mode", "mode framing", gitFixtureRecord("0100644", "x", leaf)},
		{"symlink", "unsupported tree mode", gitFixtureRecord("120000", "x", leaf)},
		{"gitlink", "unsupported tree mode", gitFixtureRecord("160000", "x", leaf)},
		{"padded directory mode", "unsupported tree mode", gitFixtureRecord("040000", "x", empty)},
		{"missing NUL", "truncated tree record", []byte("100644 x")},
		{"empty component", "truncated tree record", file("")},
		{"256-byte component", "truncated tree record", file(strings.Repeat("x", 256))},
		{"embedded slash", "slash in tree component", file("a/b")},
		{"short ID", "truncated tree record", good[:len(good)-1]},
		{"trailing partial record", "mode framing", append(append([]byte(nil), good...), 'x')},
		{"zero file ID", "invalid SHA-1", gitFixtureRecord("100644", "x", gitZeroID)},
		{"zero subtree ID", "invalid SHA-1", gitFixtureRecord("40000", "x", gitZeroID)},
		{"identical records", "unordered or duplicate", append(file("x"), good...)},
		{"descending byte order", "unordered or duplicate", append(file("a"), file("Z")...)},
		{"directory slash affects sort", "unordered or duplicate", append(dir("x"), file("x.y")...)},
		{"ASCII case collision", "case collision", append(file("A"), file("a")...)},
		{"file and directory same full path", "case collision", append(file("x"), dir("x")...)},
		{"non-ASCII after ASCII", "non-printable ASCII", append(file("z"), file("\xff")...)},
		{"unsafe component", "invalid tree path", file(".GiT")},
		{"regular source-root prefix", "non-directory Go source root", file("implementations")},
	} {
		id := store.add("tree", tc.body)
		remaining := 33554432
		store.calls = nil
		_, err := treeEntries(id, store.read, &remaining)
		if err := gitFixtureReject(tc.label, err, tc.detail); err != nil {
			return err
		}
		wantCalls := []string{id}
		if tc.label == "directory slash affects sort" {
			// Visit x/ before discovering that the following x.y is out of order.
			wantCalls = append(wantCalls, empty)
		}
		if !reflect.DeepEqual(store.calls, wantCalls) {
			return fmt.Errorf("%s: tree reads %v, want %v", tc.label, store.calls, wantCalls)
		}
	}
	for i := range gitGoRootParts {
		parts := append([]string(nil), gitGoRootParts...)
		parts[i] = strings.ToLower(parts[i])
		if parts[i] == gitGoRootParts[i] {
			parts[i] = strings.ToUpper(parts[i])
		}
		root := store.nest(parts, file("main.go"))
		remaining := 33554432
		store.calls = nil
		_, err := treeEntries(root, store.read, &remaining)
		if err := gitFixtureReject("root alias "+strings.Join(parts, "/"), err, "aliased"); err != nil {
			return err
		}
		if len(store.calls) != i+1 {
			return fmt.Errorf("read past source root alias %q: %v", parts[i], store.calls)
		}
	}
	root := store.nest(gitGoRootParts, dir("nested"))
	remaining := 33554432
	_, err := treeEntries(root, store.read, &remaining)
	if err := gitFixtureReject("nested Go directory", err, "invalid Go source entry"); err != nil {
		return err
	}
	root = store.nest(gitGoRootParts, append(file("AGENTS.md"), gitFixtureRecord("100755", "main.go", leaf)...))
	remaining = 33554432
	got, err := treeEntries(root, store.read, &remaining)
	want := []string{"implementations", "implementations/go", "implementations/go/src", strings.TrimSuffix(gitGoRoot, "/"), gitGoRoot + "AGENTS.md", gitGoRoot + "main.go"}
	if err != nil || !reflect.DeepEqual(got.order, want) ||
		got.entries[gitGoRoot+"main.go"] != (gitTreeEntry{"100755", leaf}) {
		return fmt.Errorf("canonical Go subtree: order=%q error=%v", got.order, err)
	}
	store.calls = nil
	remaining = 0
	got, err = treeEntries(empty, store.read, &remaining)
	if err != nil || remaining != 0 || len(got.order) != 0 || len(got.entries) != 0 ||
		!reflect.DeepEqual(store.calls, []string{empty}) {
		return fmt.Errorf("empty root should be visited but not recorded: tree=%v calls=%v remaining=%d error=%v", got, store.calls, remaining, err)
	}
	return nil
}

func gitFixtureFlat(count, nameBytes int, leaf string) []byte {
	raw, err := hex.DecodeString(leaf)
	if err != nil || len(raw) != 20 {
		panic("invalid fixture blob ID")
	}
	data := make([]byte, 0, nameBytes+28*count)
	padding := strings.Repeat("x", 255)
	for i := 0; i < count; i++ {
		width := nameBytes / count
		if i < nameBytes%count {
			width++
		}
		data = append(data, "100644 "...)
		data = strconv.AppendInt(data, int64(100000+i), 10)
		data = append(data, padding[:width-6]...)
		data = append(data, 0)
		data = append(data, raw...)
	}
	return data
}

func gitFixtureLimits() error {
	const leaf = "ce013625030ba8dba906f756967f9e9ca394464a"
	for _, tc := range []struct {
		label, detail string
		count, size   int
		parts         []string
	}{
		{"largest tree body", "", 30000, 8388607, nil},
		{"exclusive tree body cap", "tree body byte limit", 30000, 8388608, nil},
		{"exact entry count", "", 50000, 50000 * 34, nil},
		{"exceeded entry count", "tree entry limit", 50001, 50001 * 34, nil},
	} {
		body := gitFixtureFlat(tc.count, tc.size-28*tc.count, leaf)
		if len(body) != tc.size {
			return fmt.Errorf("%s input: got %d bytes, want %d", tc.label, len(body), tc.size)
		}
		var store gitFixtureStore
		root := store.add("tree", body)
		remaining := 33554432
		tree, err := treeEntries(root, store.read, &remaining)
		if !reflect.DeepEqual(store.calls, []string{root}) {
			return fmt.Errorf("%s: unexpected tree reads %v", tc.label, store.calls)
		}
		if tc.detail != "" {
			if err := gitFixtureReject(tc.label, err, tc.detail); err != nil {
				return err
			}
		} else if err != nil || len(tree.entries) != tc.count || len(tree.order) != tc.count || remaining != 33554432-tc.size {
			return fmt.Errorf("%s: entries=%d order=%d remaining=%d error=%v", tc.label, len(tree.entries), len(tree.order), remaining, err)
		}
	}
	for _, count := range []int{4096, 4097} {
		var store gitFixtureStore
		empty := store.add("tree", nil)
		var data []byte
		for i := 1; i < count; i++ {
			data = append(data, gitFixtureRecord("40000", strconv.Itoa(100000+i), empty)...)
		}
		root := store.add("tree", data)
		remaining := 33554432
		tree, err := treeEntries(root, store.read, &remaining)
		if len(store.calls) != 4096 || store.calls[0] != root || store.calls[4095] != empty {
			return fmt.Errorf("%d-tree traversal: unexpected root/repeated subtree reads (count=%d)", count, len(store.calls))
		}
		if count == 4096 {
			if err != nil || len(tree.order) != 4095 || remaining != 33554432-len(data) {
				return fmt.Errorf("exact tree count including root: entries=%d remaining=%d error=%v", len(tree.order), remaining, err)
			}
		} else if err := gitFixtureReject("4097th tree visit including root", err, "tree traversal limit"); err != nil {
			return err
		}
	}
	for _, tc := range []struct {
		label, detail string
		dirs, reads   int
		withFile      bool
	}{
		{"empty tree at depth 64", "", 64, 65, false},
		{"file under tree at depth 63", "", 63, 64, true},
		{"file under tree at depth 64", "depth 64 must be empty", 64, 65, true},
		{"tree below depth 64", "depth 64 must be empty", 65, 65, false},
	} {
		var store gitFixtureStore
		parts := strings.Split(strings.Repeat("d/", tc.dirs-1)+"d", "/")
		var body []byte
		if tc.withFile {
			body = gitFixtureRecord("100644", "f", leaf)
		}
		root := store.nest(parts, body)
		remaining := 33554432
		tree, err := treeEntries(root, store.read, &remaining)
		if len(store.calls) != tc.reads {
			return fmt.Errorf("%s: got %d reads, want %d", tc.label, len(store.calls), tc.reads)
		}
		if tc.detail != "" {
			if err := gitFixtureReject(tc.label, err, tc.detail); err != nil {
				return err
			}
		} else if err != nil || len(tree.order) != 64 {
			return fmt.Errorf("%s: got %d entries, error=%v", tc.label, len(tree.order), err)
		}
	}
	component := strings.Repeat("d", 255)
	for _, name := range []string{"f", "ff"} {
		var store gitFixtureStore
		parts := strings.Split(strings.Repeat(component+"/", 15)+component[:254], "/")
		root := store.nest(parts, gitFixtureRecord("100644", name, leaf))
		remaining := 33554432
		tree, err := treeEntries(root, store.read, &remaining)
		if name == "f" {
			path := strings.Join(parts, "/") + "/f"
			if len(path) != 4096 || err != nil || len(tree.order) != 17 || tree.order[16] != path ||
				tree.entries[path] != (gitTreeEntry{"100644", leaf}) {
				return fmt.Errorf("rejected exact 4096-byte path with 255-byte components: %v", err)
			}
		} else if err := gitFixtureReject("4097-byte path", err, "path byte limit"); err != nil {
			return err
		}
	}
	for _, delta := range []int{0, 1} {
		var store gitFixtureStore
		parts := []string{component, component, component, component}
		const count = 27000
		// Directory paths charge 255+511+767+1023; each leaf adds its 1024-byte prefix.
		nameBytes := 33554432 + delta - (255 + 511 + 767 + 1023) - count*1024
		body := gitFixtureFlat(count, nameBytes, leaf)
		root := store.nest(parts, body)
		remaining := 33554432
		tree, err := treeEntries(root, store.read, &remaining)
		if delta == 0 {
			sum := 0
			for _, path := range tree.order {
				sum += len(path)
			}
			if err != nil || len(tree.order) != count+4 || sum != 33554432 || remaining <= 0 {
				return fmt.Errorf("exact independent path budget: entries=%d path bytes=%d object budget=%d error=%v", len(tree.order), sum, remaining, err)
			}
		} else if err := gitFixtureReject("aggregate path budget exceeded by one byte", err, "path byte limit"); err != nil {
			return err
		}
	}
	return nil
}

func gitFixtureCommits() error {
	const tree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
	const ids = "\nauthor \ncommitter "
	head := "tree " + tree
	base := head + ids
	message := "subject\r\n\nparent not a header\n\xff\n\n"
	padded := base + "\nx " + strings.Repeat("p", 65536-len(base)-3)
	var parents []string
	var parentLines strings.Builder
	for i := 64; i > 0; i-- {
		id := fmt.Sprintf("%040x", i)
		parents = append(parents, id)
		parentLines.WriteString("\nparent " + id)
	}
	for _, tc := range []struct {
		label, data, message string
		parents              []string
	}{
		{"no parents or message", base + "\n\n", "", nil},
		{"ordered 64 parents and unchanged message", head + parentLines.String() + ids + "\n\n" + message, message, parents},
		{"unreserved and continuation headers", base + "\nencoding UTF-8\n tree x\ntreeish x\nparent\nauthorish x\ncommitterish x\n\n" + message, message, nil},
		{"separator at 65536", padded + "\n\n" + message, message, nil},
	} {
		gotTree, gotParents, gotMessage, err := commitBody([]byte(tc.data))
		if err != nil || gotTree != tree || !reflect.DeepEqual(gotParents, tc.parents) || string(gotMessage) != tc.message {
			return fmt.Errorf("%s: tree=%q parents=%v message=%q error=%v", tc.label, gotTree, gotParents, gotMessage, err)
		}
	}
	for _, tc := range []struct{ label, data, detail string }{
		{"no separator", base + "\n", "framing"},
		{"separator at zero even with valid headers later", "\n\n" + base + "\n\n", "framing"},
		{"separator at one passes framing, not header grammar", "x\n\n", "missing commit tree"},
		{"separator at 65537", padded + "p\n\n", "framing"},
		{"NUL in header", base + "\nx \x00\n\n", "framing"},
		{"NUL in message", base + "\n\ninvalid\x00message", "framing"},
		{"missing initial tree header", "extra " + head + ids + "\n\n", "missing commit tree"},
		{"tree without space", "tree" + ids + "\n\n", "missing commit tree"},
		{"invalid tree ID", "tree " + gitZeroID + ids + "\n\n", "commit tree: invalid"},
		{"invalid parent ID", head + "\nparent " + strings.ToUpper(tree) + ids + "\n\n", "commit parent: invalid"},
		{"65 parents", head + parentLines.String() + "\nparent " + tree + ids + "\n\n", "too many commit parents"},
		{"missing author", head + "\ncommitter C\n\n", "invalid commit identities"},
		{"missing committer", head + "\nauthor A\n\n", "invalid commit identities"},
		{"swapped identities", head + "\ncommitter C\nauthor A\n\n", "invalid commit identities"},
		{"author needs a space", head + "\nauthor\ncommitter C\n\n", "invalid commit identities"},
		{"committer needs a space", head + "\nauthor A\ncommitter\n\n", "invalid commit identities"},
		{"nonconsecutive parent", head + "\nparent " + tree + "\nx y\nparent " + tree + ids + "\n\n", "invalid commit identities"},
	} {
		_, _, _, err := commitBody([]byte(tc.data))
		if err := gitFixtureReject(tc.label, err, tc.detail); err != nil {
			return err
		}
	}
	for _, prefix := range []string{"tree ", "parent ", "author ", "committer "} {
		_, _, _, err := commitBody([]byte(base + "\nx y\n" + prefix + tree + "\n\n"))
		if err := gitFixtureReject("later reserved header "+prefix, err, "later commit header"); err != nil {
			return err
		}
	}
	return nil
}

func gitFixtureTrailers() error {
	hash := strings.Repeat("ab012345", 8)
	expected := map[string]string{"Goal-Id": "g", "Ambition-Id": "A1.b_C-d", "Contract-Hash": hash}
	line := func(key, value string) string { return key + ": " + value + "\n" }
	form := func(values map[string]string) string {
		return line("Goal-Id", values["Goal-Id"]) + line("Ambition-Id", values["Ambition-Id"]) +
			line("Contract-Hash", values["Contract-Hash"])
	}
	block := form(expected)
	check := func(label, input string, values map[string]string, want, malformed bool) error {
		got, err := trailerMatch([]byte(input), values)
		if got != want || (err != nil) != malformed {
			return fmt.Errorf("%s: match=%t error=%v, want match=%t framing error=%t", label, got, err, want, malformed)
		}
		return nil
	}
	for _, valid := range []string{
		block,
		line("Contract-Hash", hash) + "Notes: Ren\xc3\xa9e: example\n" +
			line("Goal-Id", "g") + "Unknown: \n" + line("Ambition-Id", "A1.b_C-d"),
	} {
		if err := check("valid trailers in arbitrary order", valid, expected, true, false); err != nil {
			return err
		}
	}
	if err := check("empty input", "", expected, false, false); err != nil {
		return err
	}
	if err := check("missing expected values", block, nil, false, false); err != nil {
		return err
	}
	for _, key := range []string{"Goal-Id", "Ambition-Id", "Contract-Hash"} {
		original := line(key, expected[key])
		alias := line(strings.ToLower(key), expected[key])
		different := "other"
		if key == "Contract-Hash" {
			different = strings.Repeat("c", 64)
		}
		for _, tc := range []struct{ label, input string }{
			{"missing", strings.Replace(block, original, "", 1)},
			{"misspelled", strings.Replace(block, original, alias, 1)},
			{"duplicate", block + original},
			{"mixed-case duplicate", block + alias},
			{"unequal", strings.Replace(block, original, line(key, different), 1)},
		} {
			if err := check(key+" "+tc.label, tc.input, expected, false, false); err != nil {
				return err
			}
		}
		var valid, invalid []string
		if key == "Contract-Hash" {
			valid = []string{strings.Repeat("0", 64)}
			invalid = []string{hash[:63], hash + "0", strings.ToUpper(hash), strings.Repeat("g", 64)}
		} else {
			valid = []string{"9", "z" + strings.Repeat("A._-0", 51)}
			invalid = []string{"", strings.Repeat("A", 257), ".a", "_a", "-a", "a b", "a ", "a/b", "a:b", "a\xc3\xa9"}
		}
		for _, want := range []bool{true, false} {
			cases := invalid
			if want {
				cases = valid
			}
			for _, value := range cases {
				values := map[string]string{"Goal-Id": "g", "Ambition-Id": "A1.b_C-d", "Contract-Hash": hash}
				values[key] = value
				label := fmt.Sprintf("%s value %q (%d bytes)", key, value, len(value))
				if err := check(label, form(values), values, want, false); err != nil {
					return err
				}
			}
		}
	}
	for _, input := range []string{
		strings.TrimSuffix(block, "\n"), block + "\n", block + ": value\n",
		block + "No-Colon\n", block + "Other:\n", block + "Other:\tvalue\n",
		block + "Other:x: value\n", block + "Other: \x00\n", block + "Other: \xff\n",
		"goal-id: g\n" + block + "malformed\n",
	} {
		if err := check(fmt.Sprintf("malformed block %q", input), input, expected, false, true); err != nil {
			return err
		}
	}
	return nil
}

func gitFixtureConfig() error {
	const format = "core.repositoryformatversion\n"
	const bare = "core.bare\n"
	const minimal = format + "0\x00" + bare + "true\x00"
	for _, data := range []string{
		minimal,
		"extensions.objectformat\nsha1\x00" + bare + "true\x00" + format + "1\x00" +
			"core.filemode\ntrue\x00core.ignorecase\nfalse\x00core.precomposeunicode\ntrue\x00core.logallrefupdates\nfalse\x00",
		minimal + "core.filemode\nfalse\x00core.ignorecase\ntrue\x00core.precomposeunicode\nfalse\x00",
	} {
		if err := configOkay([]byte(data)); err != nil {
			return fmt.Errorf("rejected safe configuration %q: %w", data, err)
		}
	}
	for _, tc := range []struct{ label, data, detail string }{
		{"empty", "", "missing bare"},
		{"missing bare", format + "0\x00", "missing bare"},
		{"missing format", bare + "true\x00", "missing bare"},
		{"empty record", minimal + "\x00", "length or terminator"},
		{"missing final NUL", strings.TrimSuffix(minimal, "\x00"), "length or terminator"},
		{"one-byte record reaches syntax check", minimal + "x\x00", "record framing"},
		{"empty key", minimal + "\ntrue\x00", "record framing"},
		{"missing LF", minimal + "core.filemode=true\x00", "record framing"},
		{"multiple LFs", minimal + "core.filemode\ntrue\n\x00", "record framing"},
		{"1024-byte record reaches value check", minimal + "core.filemode\n" + strings.Repeat("x", 1024-len("core.filemode\n")) + "\x00", "configuration value"},
		{"1025-byte record", minimal + "core.filemode\n" + strings.Repeat("x", 1025-len("core.filemode\n")) + "\x00", "length or terminator"},
		{"duplicate required key", minimal + bare + "true\x00", "duplicate"},
		{"duplicate optional key", minimal + "core.filemode\ntrue\x00core.filemode\nfalse\x00", "duplicate"},
		{"unknown key", minimal + "include.path\nother\x00", "unknown"},
		{"case-sensitive key", minimal + "Core.filemode\ntrue\x00", "unknown"},
		{"bare false", format + "0\x00" + bare + "false\x00", "configuration value"},
		{"format 2", format + "2\x00" + bare + "true\x00", "configuration value"},
		{"format 00", format + "00\x00" + bare + "true\x00", "configuration value"},
		{"empty optional value", minimal + "core.filemode\n\x00", "configuration value"},
		{"case-sensitive boolean", minimal + "core.ignorecase\nTrue\x00", "configuration value"},
		{"numeric boolean", minimal + "core.precomposeunicode\n1\x00", "configuration value"},
		{"setting cannot have trailing whitespace", minimal + "core.filemode\ntrue \x00", "configuration value"},
		{"logging enabled", minimal + "core.logallrefupdates\ntrue\x00", "configuration value"},
		{"non-sha1 format", minimal + "extensions.objectformat\nsha256\x00", "configuration value"},
	} {
		if err := gitFixtureReject(tc.label, configOkay([]byte(tc.data)), tc.detail); err != nil {
			return err
		}
	}
	return nil
}

func gitFixturePacked() error {
	const id = "ce013625030ba8dba906f756967f9e9ca394464a"
	const header = "# pack-refs with:"
	const record = id + " refs/heads/main\n"
	long := header + strings.Repeat(" peeled", 65) + strings.Repeat(" fully-peeled", 3)
	if len(long)+1 != 512 {
		return fmt.Errorf("packed ref boundary input is %d bytes, want 512", len(long)+1)
	}
	for _, tc := range []struct{ data, id string }{
		{record, id}, {header + "\n", ""}, {header + " \n", ""},
		{header + " peeled fully-peeled sorted \n" + record, id},
		{header + " sorted peeled sorted\n" + record, id}, {long + "\n", ""},
	} {
		got, err := packedRefs([]byte(tc.data))
		if err != nil || got != tc.id {
			return fmt.Errorf("valid packed refs of %d bytes: id=%q error=%v, want %q", len(tc.data), got, err, tc.id)
		}
	}
	for _, tc := range []struct{ label, data string }{
		{"empty input", ""}, {"blank record", "\n"}, {"513 bytes", long + " \n"},
		{"missing final LF", strings.TrimSuffix(record, "\n")},
		{"missing header LF", header}, {"CRLF", strings.TrimSuffix(record, "\n") + "\r\n"},
		{"wrong header prefix", "# Pack-refs with: sorted\n"},
		{"unknown header token", header + " unknown\n"},
		{"header token lacks space", header + "peeled\n"},
		{"header token has two spaces", header + "  peeled\n"},
		{"header token has tab", header + "\tpeeled\n"},
		{"two trailing spaces", header + " sorted  \n"},
		{"record before header", record + header + "\n"},
		{"two headers", header + "\n" + header + "\n"},
		{"extra blank line", header + "\n\n"},
		{"two records", header + "\n" + record + record},
		{"peeled ID record", record + "^" + id + "\n"},
		{"invalid ref", id + " refs/heads/other\n"},
		{"ref has suffix", id + " refs/heads/main \n"},
		{"two spaces", id + "  refs/heads/main\n"},
		{"tab instead of space", id + "\trefs/heads/main\n"},
		{"zero ID", gitZeroID + " refs/heads/main\n"},
		{"uppercase ID", strings.ToUpper(id) + " refs/heads/main\n"},
		{"short ID", id[:39] + " refs/heads/main\n"},
	} {
		got, err := packedRefs([]byte(tc.data))
		if got != "" || err == nil {
			return fmt.Errorf("%s should reject packed refs: id=%q error=%v", tc.label, got, err)
		}
	}
	return nil
}

func gitFixtureNamesAndArgs() error {
	for _, tc := range []struct {
		name string
		want bool
	}{
		{"info", true}, {"pack", true}, {"00", true}, {"af", true}, {"f9", true},
		{"", false}, {"a", false}, {"abc", false}, {"AB", false}, {"ag", false},
		{"a/", false}, {"info\n", false}, {"PACK", false}, {"Info", false},
	} {
		if got := bucketName(tc.name); got != tc.want {
			return fmt.Errorf("bucketName(%q)=%t, want %t", tc.name, got, tc.want)
		}
	}
	loose := strings.Repeat("af", 19)
	pack := "pack-" + strings.Repeat("af", 20)
	for _, tc := range []struct {
		bucket, name string
		want         bool
	}{
		{"af", loose, true}, {"00", strings.Repeat("0", 38), true},
		{"af", loose[:37], false}, {"af", loose + "a", false}, {"af", strings.ToUpper(loose), false},
		{"af", loose[:37] + "g", false}, {"af", loose[:37] + "/", false}, {"af", loose + "\n", false},
		{"AF", loose, false}, {"ag", loose, false}, {"info", loose, false}, {"info", "alternates", false},
		{"pack", pack + ".pack", true}, {"pack", pack + ".idx", true}, {"pack", pack + ".rev", true},
		{"pack", "pack-" + gitZeroID + ".pack", true},
		{"pack", pack + ".promisor", false}, {"pack", pack + ".PACK", false}, {"pack", pack + ".idx\n", false},
		{"pack", pack, false}, {"pack", pack[1:] + ".pack", false}, {"pack", pack[:44] + ".pack", false},
		{"pack", pack + "a.pack", false}, {"pack", pack[:44] + "g.pack", false},
		{"pack", "pack-" + strings.ToUpper(pack[5:]) + ".pack", false},
		{"pack", loose, false}, {"af", pack + ".pack", false}, {"info", pack + ".pack", false},
	} {
		if got := memberName(tc.bucket, tc.name); got != tc.want {
			return fmt.Errorf("memberName(%q, %q)=%t, want %t", tc.bucket, tc.name, got, tc.want)
		}
	}
	want := []string{
		"diff-tree", "-r", "-p", "--binary", "--full-index", "--no-renames", "--no-ext-diff",
		"--no-textconv", "--no-color", "--no-commit-id", "--src-prefix=a/", "--dst-prefix=b/",
		"--diff-algorithm=myers", "old tree", "new-tree", "--",
	}
	if got := patchArgs("old tree", "new-tree"); !reflect.DeepEqual(got, want) {
		return fmt.Errorf("diff arguments: got %q, want %q", got, want)
	}
	return nil
}
