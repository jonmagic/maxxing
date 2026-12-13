package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	gitPinConfigCap = 16384
	gitPinOutputCap = 8388608
	gitPinBudget    = 33554432
)

type pinnedGit struct {
	commit string
	store  string
	fs     gitStorageFS
	owner  uint32
	root   [2]uint64
	run    func(CommandOptions) (CommandResult, error)
	paths  []string
	blobs  map[string]string
	busy   atomic.Bool
}

func gitPinCommandOptions(store string, config bool, args []string, stdin []byte) CommandOptions {
	const bin = "/Library/Developer/CommandLineTools/usr/bin"
	argv := []string{bin + "/git", "--no-replace-objects"}
	cwd, cap := "/", gitPinConfigCap
	if !config {
		cwd, cap = store, gitPinOutputCap
		argv = append(argv, "--git-dir="+store,
			"-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
			"-c", "core.attributesFile=/dev/null", "-c", "core.quotePath=true",
			"-c", "core.ignorecase=false", "-c", "core.precomposeUnicode=false")
	}
	env := []string{
		"HOME=/dev/null", "XDG_CONFIG_HOME=/dev/null", "PATH=" + bin, "LC_ALL=C",
		"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_SYSTEM=/dev/null", "GIT_CONFIG_GLOBAL=/dev/null",
		"GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1", "GIT_ATTR_NOSYSTEM=1",
		"GIT_ALLOW_PROTOCOL=", "GIT_OPTIONAL_LOCKS=0",
		"GIT_AUTHOR_NAME=Maxxing", "GIT_AUTHOR_EMAIL=maxxing@example.invalid",
		"GIT_COMMITTER_NAME=Maxxing", "GIT_COMMITTER_EMAIL=maxxing@example.invalid",
	}
	return gitPinOptions(append(argv, args...), cwd, env, stdin, 10000, cap)
}

func pinGit(store string) (*pinnedGit, error) {
	return pinGitWith(store, osGitStorageFS{}, uint32(os.Getuid()), runCommand)
}

func pinGitWith(store string, fs gitStorageFS, owner uint32, run func(CommandOptions) (CommandResult, error)) (*pinnedGit, error) {
	if !filepath.IsAbs(store) || filepath.Clean(store) != store || strings.ContainsRune(store, 0) || store == "/" {
		return nil, fmt.Errorf("expected exact absolute repository path: %q", store)
	}
	root, err := exact(fs, store, "directory", owner)
	if err != nil {
		return nil, err
	}
	p := &pinnedGit{store: store, fs: fs, owner: owner, root: gitPinIdentity(root), run: run}
	tip, baseline, err := p.gate()
	if err != nil {
		return nil, err
	}
	p.commit = tip
	body, err := p.verified("commit", tip)
	if err != nil {
		return nil, err
	}
	treeID, _, _, err := commitBody(body)
	if err != nil {
		return nil, err
	}
	remaining := gitPinBudget
	tree, err := treeEntries(treeID, func(id string) ([]byte, error) {
		return p.object("tree", id)
	}, &remaining)
	if err != nil {
		return nil, err
	}
	if err := verifyTreeLeaves(tree, func(id string) ([]byte, error) {
		return p.object("blob", id)
	}, &remaining); err != nil {
		return nil, err
	}
	if err := p.unchanged(baseline); err != nil {
		return nil, err
	}
	p.paths, p.blobs = gitPinTreeFiles(tree)
	return p, nil
}

func (p *pinnedGit) git(config bool, args []string, stdin []byte) ([]byte, error) {
	result, err := p.run(gitPinCommandOptions(p.store, config, args, stdin))
	if err != nil {
		return nil, err
	}
	cap := gitPinOutputCap
	if config {
		cap = gitPinConfigCap
	}
	return gitPinCapture(result, cap, args[0])
}

func (p *pinnedGit) gate() (tip, snapshot string, err error) {
	root, err := exact(p.fs, p.store, "directory", p.owner)
	if err != nil {
		return "", "", err
	}
	if gitPinIdentity(root) != p.root {
		return "", "", fmt.Errorf("repository identity changed")
	}
	_, before, err := inspectGitStore(p.store, p.fs, p.owner)
	if err != nil {
		return "", "", err
	}
	config, err := smallFile(p.fs, filepath.Join(p.store, "config"), gitPinConfigCap, p.owner)
	if err != nil {
		return "", "", err
	}
	output, err := p.git(true, []string{"config", "--file", "-", "--no-includes", "--null", "--list"}, config)
	if err != nil {
		return "", "", err
	}
	if err := configOkay(output); err != nil {
		return "", "", err
	}
	tip, after, err := inspectGitStore(p.store, p.fs, p.owner)
	if err != nil {
		return "", "", err
	}
	if before != after {
		return "", "", fmt.Errorf("repository changed during configuration inspection")
	}
	return tip, after, nil
}

func (p *pinnedGit) unchanged(baseline string) error {
	_, snapshot, err := p.gate()
	if err != nil {
		return err
	}
	if snapshot != baseline {
		return fmt.Errorf("repository changed during verified read")
	}
	return nil
}

func (p *pinnedGit) object(kind, id string) ([]byte, error) {
	if err := oid(id); err != nil {
		return nil, err
	}
	return p.git(false, []string{"cat-file", kind, id}, nil)
}

func (p *pinnedGit) verified(kind, id string) ([]byte, error) {
	body, err := p.object(kind, id)
	if err != nil {
		return nil, err
	}
	return authenticate(kind, id, body)
}

func (p *pinnedGit) begin() (string, error) {
	if !p.busy.CompareAndSwap(false, true) {
		return "", fmt.Errorf("concurrent use of pinned transaction")
	}
	_, snapshot, err := p.gate()
	if err != nil {
		p.busy.Store(false)
	}
	return snapshot, err
}

func (p *pinnedGit) regularPaths() ([]string, error) {
	if _, err := p.begin(); err != nil {
		return nil, err
	}
	defer p.busy.Store(false)
	return append([]string{}, p.paths...), nil
}

func (p *pinnedGit) readBlob(path string) ([]byte, error) {
	baseline, err := p.begin()
	if err != nil {
		return nil, err
	}
	defer p.busy.Store(false)
	id, ok := p.blobs[path]
	if !ok {
		return nil, fmt.Errorf("path is not a pinned regular file: %q: %w", path, os.ErrNotExist)
	}
	body, err := p.verified("blob", id)
	if err != nil {
		return nil, err
	}
	if err := p.unchanged(baseline); err != nil {
		return nil, err
	}
	return body, nil
}

func gitPinAlnum(b byte) bool {
	return b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9'
}

func gitPinTrailerID(value string) bool {
	if len(value) == 0 || len(value) > 256 || !gitPinAlnum(value[0]) {
		return false
	}
	for i := 1; i < len(value); i++ {
		b := value[i]
		if !gitPinAlnum(b) && b != '.' && b != '_' && b != '-' {
			return false
		}
	}
	return true
}

const (
	goQueueAlreadyLanded = "already-landed"
	goQueueLanded        = "landed"
)

var queuePin = pinGit

var errQueueDispatchUnimplemented = errors.New("native dispatch is not implemented")

// queueCandidateRejection marks a failure caused by the candidate itself (gate or reviewer rejection).
type queueCandidateRejection struct{ error }

func (e queueCandidateRejection) Unwrap() error { return e.error }

// queuePendingGoal pairs a goal's identity trailers with its full manifest contract.
// The single-goal queue command knows only the trailers, so Contract is zero there.
// Runtime carries the manifest-level execution settings and is zero for the single-goal queue command.
type queuePendingGoal struct {
	Trailers map[string]string
	Contract queueGoal
	Runtime  queueRuntime
	Land     queueLanding
	Store    string
	Tip      string
}

// queueLanding is the pinned-Git surface a native dispatch uses to stage, commit and land a candidate.
type queueLanding interface {
	regularPaths() ([]string, error)
	readBlob(string) ([]byte, error)
	stage([]gitLandEdit, string) (string, error)
	diff(string) ([]byte, error)
	candidateCommit(string, string) (string, error)
	compareAndSwap(string, string) error
}

// queueNative holds the effectful adapters of native dispatch so checks can run in-process.
type queueNative struct {
	infer    func(queueRoute, string) (string, error)
	scratch  func() (string, func(), error)
	snapshot func(scratch string, sources map[string][]byte) (string, func(), error)
	gate     func(snapshot string, sources map[string][]byte, checks []queueCheck, store, state string) ([]gateResult, error)
	session  func(state string, run func(queueSession) error) error
}

// queueSession is one attempt inside the validated state directory.
type queueSession interface {
	attemptID() string
	reserveOpenAI(time.Time, int) (bool, error)
	receipt(name string, data []byte) error
}

type stateSession struct {
	state   *queueState
	attempt *queueAttempt
}

func (s stateSession) attemptID() string { return s.attempt.id }
func (s stateSession) reserveOpenAI(now time.Time, limit int) (bool, error) {
	return s.state.reserveOpenAI(now, limit)
}
func (s stateSession) receipt(name string, data []byte) error {
	return s.attempt.writeReceipt(name, data)
}

func stateAttempt(path string, run func(queueSession) error) error {
	return withQueueState(path, func(s *queueState) (err error) {
		attempt, err := s.newAttempt()
		if err != nil {
			return err
		}
		defer func() { err = errors.Join(err, attempt.close()) }()
		return run(stateSession{s, attempt})
	})
}

func privateScratch() (string, func(), error) {
	dir, err := os.MkdirTemp("", "maxxing-queue-")
	if err != nil {
		return "", nil, err
	}
	return dir, func() { os.RemoveAll(dir) }, nil
}

var queueAdapters = queueNative{runInference, privateScratch, materializeGateSnapshot, runGoGate, stateAttempt}

func materializeGateSnapshot(scratch string, sources map[string][]byte) (string, func(), error) {
	root, err := os.MkdirTemp(scratch, "gate-")
	if err != nil {
		return "", nil, err
	}
	var dirs []string
	cleanup := func() {
		for _, dir := range dirs {
			os.Chmod(dir, 0o700)
		}
		os.Chmod(root, 0o700)
		os.RemoveAll(root)
	}
	fail := func(err error) (string, func(), error) { cleanup(); return "", nil, err }
	for path, data := range sources {
		full := filepath.Join(root, path)
		dir := filepath.Dir(full)
		for d := dir; d != root; d = filepath.Dir(d) {
			if _, err := os.Stat(d); err != nil {
				dirs = append(dirs, d)
			}
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fail(err)
		}
		if err := os.WriteFile(full, data, 0o444); err != nil {
			return fail(err)
		}
		if err := os.Chmod(full, 0o444); err != nil {
			return fail(err)
		}
	}
	for _, dir := range dirs {
		if err := os.Chmod(dir, 0o555); err != nil {
			return fail(err)
		}
	}
	physical, err := filepath.EvalSymlinks(root)
	if err != nil || physical != root {
		return fail(errors.New("gate snapshot path is not canonical"))
	}
	if err := os.Chmod(root, 0o555); err != nil {
		return fail(err)
	}
	return root, cleanup, nil
}

// nativeQueueDispatch runs one pending manifest goal: build, stage, gate, independent review, then guarded landing.
func nativeQueueDispatch(state string, goal queuePendingGoal) error {
	return queueAdapters.dispatch(state, goal)
}

func (a queueNative) dispatch(state string, goal queuePendingGoal) error {
	if goal.Contract.ID == "" || goal.Land == nil || state == "" {
		return errQueueDispatchUnimplemented
	}
	return a.session(state, func(s queueSession) error { return a.attempt(s, goal) })
}

func gateSignalName(sig syscall.Signal) string {
	switch sig {
	case syscall.SIGHUP:
		return "SIGHUP"
	case syscall.SIGINT:
		return "SIGINT"
	case syscall.SIGQUIT:
		return "SIGQUIT"
	case syscall.SIGABRT:
		return "SIGABRT"
	case syscall.SIGKILL:
		return "SIGKILL"
	case syscall.SIGSEGV:
		return "SIGSEGV"
	case syscall.SIGPIPE:
		return "SIGPIPE"
	case syscall.SIGTERM:
		return "SIGTERM"
	}
	return fmt.Sprintf("SIG%d", int(sig))
}

func gateEvidence(results []gateResult) ([]byte, bool, error) {
	type gateJSON struct {
		Kind        string   `json:"kind"`
		Args        []string `json:"args"`
		Passed      bool     `json:"passed"`
		Termination string   `json:"termination"`
		ExitCode    *int     `json:"exitCode"`
		Signal      *string  `json:"signal"`
		Stdout      string   `json:"stdout"`
		Stderr      string   `json:"stderr"`
	}
	evidence := make([]gateJSON, len(results))
	passed := len(results) >= 2
	for i, r := range results {
		var code *int
		if r.ExitCode >= 0 {
			exit := r.ExitCode
			code = &exit
		}
		var signal *string
		if r.Signal != 0 {
			name := gateSignalName(r.Signal)
			signal = &name
		}
		evidence[i] = gateJSON{r.kind, r.args, r.passed, string(r.Status), code, signal,
			base64.StdEncoding.EncodeToString(r.Stdout), base64.StdEncoding.EncodeToString(r.Stderr)}
		passed = passed && r.passed
	}
	doc, err := json.Marshal(map[string]any{"passed": passed, "results": evidence})
	return doc, passed, err
}

func (a queueNative) attempt(s queueSession, goal queuePendingGoal) error {
	contract := goal.Contract
	route := goal.Runtime.CopilotBuilder
	if goal.Runtime.OpenAICallsPerDay > 0 {
		reserved, err := s.reserveOpenAI(time.Now().UTC(), goal.Runtime.OpenAICallsPerDay)
		if err != nil {
			return fmt.Errorf("reserve openai: %w", err)
		}
		if reserved {
			route = goal.Runtime.OpenAIBuilder
		}
	}
	paths, err := goal.Land.regularPaths()
	if err != nil {
		return err
	}
	sources := map[string][]byte{}
	for _, path := range paths {
		if strings.HasPrefix(path, gateGoRoot) && strings.HasSuffix(path, ".go") {
			if sources[path], err = goal.Land.readBlob(path); err != nil {
				return fmt.Errorf("read Go source %s: %w", path, err)
			}
		}
	}
	context := map[string]string{}
	for _, path := range contract.EditableFiles {
		if data, ok := sources[path]; ok {
			context[path] = string(data)
		} else if data, err := goal.Land.readBlob(path); err == nil {
			context[path] = string(data)
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("read editable file %s: %w", path, err)
		}
	}
	for _, path := range contract.ContextFiles {
		if data, ok := sources[path]; ok {
			context[path] = string(data)
		} else if data, err := goal.Land.readBlob(path); err != nil {
			return fmt.Errorf("read context file %s: %w", path, err)
		} else {
			context[path] = string(data)
		}
	}
	goalJSON, err := json.Marshal(contract)
	if err != nil {
		return err
	}
	request, err := json.Marshal(map[string]any{
		"instruction": `Implement the goal. Reply with only one JSON object {"edits":[{"path":"...","old":"exact unique fragment or null to create","new":"replacement"}]} that edits only editableFiles.`,
		"goal":        json.RawMessage(goalJSON),
		"files":       context,
	})
	if err != nil {
		return err
	}
	answer, err := a.infer(route, string(request))
	if err != nil {
		return fmt.Errorf("builder: %w", err)
	}
	planned, err := planGoProposal(contract, sources, []byte(answer))
	if err != nil {
		return fmt.Errorf("builder proposal: %w", err)
	}
	var edits []gitLandEdit
	for path, data := range planned {
		edits = append(edits, gitLandEdit{path, data})
		if strings.HasPrefix(path, gateGoRoot) {
			sources[path] = data
		}
	}
	slices.SortFunc(edits, func(x, y gitLandEdit) int { return strings.Compare(x.path, y.path) })
	scratch, dropScratch, err := a.scratch()
	if err != nil {
		return fmt.Errorf("scratch: %w", err)
	}
	defer dropScratch()
	tree, err := goal.Land.stage(edits, filepath.Join(scratch, "index"))
	if err != nil {
		return fmt.Errorf("stage candidate: %w", err)
	}
	snapshot, cleanup, err := a.snapshot(scratch, sources)
	if err != nil {
		return fmt.Errorf("gate snapshot: %w", err)
	}
	defer cleanup()
	diff, err := goal.Land.diff(tree)
	if err != nil {
		return err
	}
	if err := s.receipt("diff.patch", diff); err != nil {
		return err
	}
	results, err := a.gate(snapshot, sources, contract.Checks, goal.Store, scratch)
	if err != nil {
		return fmt.Errorf("gate: %w", err)
	}
	gateDoc, passed, err := gateEvidence(results)
	if err != nil {
		return err
	}
	if err := s.receipt("gate.json", gateDoc); err != nil {
		return err
	}
	if !passed {
		return queueCandidateRejection{fmt.Errorf("gate failed: %s", gateDoc)}
	}
	prompt, err := reviewPrompt(string(goalJSON), goal.Tip, tree, diff, string(gateDoc))
	if err != nil {
		return err
	}
	reply, err := a.infer(goal.Runtime.CopilotReviewer, prompt)
	if err != nil {
		return fmt.Errorf("review: %w", err)
	}
	verdict := reviewVerdict(reply)
	if err := s.receipt("review.txt", []byte(reply)); err != nil {
		return err
	}
	if !verdict.Approved {
		if verdict.Reason == "" {
			return errors.New("invalid review verdict")
		}
		return queueCandidateRejection{fmt.Errorf("review rejected: %q", verdict.Reason)}
	}
	healthResults, err := a.gate(snapshot, sources, contract.Checks, goal.Store, scratch)
	if err != nil {
		return fmt.Errorf("health: %w", err)
	}
	healthDoc, healthy, err := gateEvidence(healthResults)
	if err != nil {
		return err
	}
	if err := s.receipt("health.json", healthDoc); err != nil {
		return err
	}
	if !healthy {
		return fmt.Errorf("health failed: %s", healthDoc)
	}
	title := strings.Join(strings.Fields(contract.Title), " ")
	if title == "" {
		title = "Goal " + contract.ID
	}
	message := fmt.Sprintf("%s\n\nGoal-Id: %s\nAmbition-Id: %s\nContract-Hash: %s\nAttempt-Id: %s\n", title,
		goal.Trailers["Goal-Id"], goal.Trailers["Ambition-Id"], goal.Trailers["Contract-Hash"], s.attemptID())
	commit, err := goal.Land.candidateCommit(tree, message)
	if err != nil {
		return err
	}
	return goal.Land.compareAndSwap(goal.Tip, commit)
}

// queueRuntime is the operator-controlled manifest state a dispatcher needs to run a goal.
type queueRuntime struct {
	OpenAICallsPerDay    int
	RetryFailedCandidate bool
	OpenAIBuilder        queueRoute
	CopilotBuilder       queueRoute
	CopilotReviewer      queueRoute
}

func unimplementedQueueDispatch(string, queuePendingGoal) error { return errQueueDispatchUnimplemented }

// queueDispatch is the hook for native execution and receives the validated absolute state directory
// (empty for the single-goal queue command) and the first pending goal's trailers and full contract;
// the default runs the goal natively and refuses goals that lack a manifest contract.
var queueDispatch = nativeQueueDispatch

// goQueueCommand handles: queue <store> <goal-id> <ambition-id> <contract-hash>.
func goQueueCommand(args []string, stdout, stderr io.Writer) int {
	if len(args) != 5 || args[0] != "queue" || !gitPinTrailerID(args[2]) || !gitPinTrailerID(args[3]) || !gitLowerHex(args[4], 64) {
		fmt.Fprint(stderr, usage)
		return 2
	}
	p, err := queuePin(args[1])
	if err == nil {
		var state string
		state, err = p.replayDispatch(func(goal queuePendingGoal) error { return queueDispatch("", goal) }, queuePendingGoal{Trailers: map[string]string{"Goal-Id": args[2], "Ambition-Id": args[3], "Contract-Hash": args[4]}})
		if err == nil {
			return writeOutput(stdout, stderr, state+"\n")
		}
	}
	fmt.Fprintf(stderr, "queue: %v\n", err)
	return 1
}

// goRunQueueCommand handles: run-queue <bare-target> <state-directory> <queue-json>.
// It bridges every manifest goal, in order, into replay-aware dispatch.
func goRunQueueCommand(args []string, stdout, stderr io.Writer) int {
	if len(args) != 4 || args[0] != "run-queue" || !canonicalAbsPath(args[1]) || !canonicalAbsPath(args[2]) || args[3] == "" || strings.ContainsRune(args[3], 0) {
		fmt.Fprint(stderr, usage)
		return 2
	}
	state, err := runQueueManifest(args[1], args[2], args[3])
	if err != nil {
		fmt.Fprintf(stderr, "run-queue: %v\n", err)
		return 1
	}
	return writeOutput(stdout, stderr, state+"\n")
}

func canonicalAbsPath(path string) bool {
	return filepath.IsAbs(path) && !strings.ContainsRune(path, 0) && filepath.Clean(path) == path
}

var queueResolvePath = filepath.EvalSymlinks

func queuePathWithin(path, root string) bool {
	return path == root || strings.HasPrefix(path, strings.TrimSuffix(root, "/")+"/")
}

// checkQueueStoragePaths rejects overlapping store/state paths and paths whose physical location differs.
func checkQueueStoragePaths(store, state string) error {
	if queuePathWithin(store, state) || queuePathWithin(state, store) {
		return errors.New("state and store overlap")
	}
	if physical, err := queueResolvePath(store); err != nil || physical != store {
		return errors.New("store path is not canonical")
	}
	if physical, err := queueResolvePath(filepath.Dir(state)); err != nil || physical != filepath.Dir(state) {
		return errors.New("state path is not canonical")
	}
	if physical, err := queueResolvePath(state); err == nil {
		if physical != state {
			return errors.New("state path is not canonical")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.New("state path is not canonical")
	}
	return nil
}

func runQueueManifest(store, stateDirectory, manifestPath string) (string, error) {
	data, err := readQueueManifestFile(manifestPath, openQueueManifest)
	if err != nil {
		return "", err
	}
	return runQueueManifestBytes(store, stateDirectory, data)
}

type queueManifestFile interface {
	io.ReadCloser
	Stat() (os.FileInfo, error)
}

func openQueueManifest(path string, flags int) (queueManifestFile, error) {
	fd, err := syscall.Open(path, flags|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(fd), path), nil
}

// readQueueManifestFile refuses symlinks and non-regular files, and fails if the file changes while it is read.
func readQueueManifestFile(path string, open func(string, int) (queueManifestFile, error)) ([]byte, error) {
	file, err := open(path, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	before, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, errors.New("queue manifest is not a regular file")
	}
	if before.Size() > maxManifestBytes {
		return nil, fmt.Errorf("queue manifest exceeds %d bytes", maxManifestBytes)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxManifestBytes+1))
	if err != nil {
		return nil, err
	}
	after, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if int64(len(data)) != before.Size() || after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) || after.Mode() != before.Mode() || !sameManifestIdentity(before, after) {
		return nil, errors.New("queue manifest changed while reading")
	}
	return data, nil
}

// sameManifestIdentity requires both stats to expose the same device and inode.
func sameManifestIdentity(a, b os.FileInfo) bool {
	x, okA := a.Sys().(*syscall.Stat_t)
	y, okB := b.Sys().(*syscall.Stat_t)
	return okA && okB && uint64(x.Dev) == uint64(y.Dev) && uint64(x.Ino) == uint64(y.Ino)
}

// runQueueManifestBytes validates manifest bytes and bridges every goal into replay-aware dispatch.
func runQueueManifestBytes(store, stateDirectory string, data []byte) (string, error) {
	if err := checkQueueStoragePaths(store, stateDirectory); err != nil {
		return "", err
	}
	if len(data) > maxManifestBytes {
		return "", fmt.Errorf("queue manifest exceeds %d bytes", maxManifestBytes)
	}
	manifest, err := parseQueueManifest(data)
	if err != nil {
		return "", fmt.Errorf("queue manifest: %w", err)
	}
	runtime := queueRuntime{manifest.OpenAICallsPerDay, manifest.RetryFailedCandidate != nil && *manifest.RetryFailedCandidate, manifest.OpenAIBuilder, manifest.CopilotBuilder, manifest.CopilotReviewer}
	goals := make([]queuePendingGoal, len(manifest.Goals))
	for i, goal := range manifest.Goals {
		hash, err := behavioralContractHash(goal)
		if err != nil {
			return "", err
		}
		goals[i] = queuePendingGoal{Trailers: map[string]string{"Goal-Id": goal.ID, "Ambition-Id": goal.AmbitionID, "Contract-Hash": hash}, Contract: goal, Runtime: runtime}
	}
	p, err := queuePin(store)
	if err != nil {
		return "", err
	}
	for i := range goals {
		goals[i].Land, goals[i].Store, goals[i].Tip = p, store, p.commit
	}
	return p.replayDispatch(func(goal queuePendingGoal) error {
		if err := dispatchWithRetry(stateDirectory, goal, queueDispatch); err != nil {
			return fmt.Errorf("pending goal id=%s ambitionId=%s: %w", goal.Trailers["Goal-Id"], goal.Trailers["Ambition-Id"], err)
		}
		return nil
	}, goals...)
}

// The state lease joins its cleanup errors to the attempt result. A rejection
// is retryable only if it is the sole failure, including after cleanup.
func onlyCandidateRejection(err error) bool {
	switch e := err.(type) {
	case queueCandidateRejection:
		return true
	case interface{ Unwrap() []error }:
		causes := e.Unwrap()
		return len(causes) == 1 && onlyCandidateRejection(causes[0])
	default:
		return false
	}
}

func dispatchWithRetry(state string, goal queuePendingGoal, dispatch func(string, queuePendingGoal) error) error {
	err := dispatch(state, goal)
	if goal.Runtime.RetryFailedCandidate && onlyCandidateRejection(err) {
		err = dispatch(state, goal)
	}
	return err
}

// replayDispatch consults pinned history in goal order before any dispatch: it reports
// already-landed only when every goal's trailers match, otherwise it dispatches once
// for the first pending goal, and history errors never dispatch.
func (p *pinnedGit) replayDispatch(dispatch func(queuePendingGoal) error, goals ...queuePendingGoal) (string, error) {
	for _, goal := range goals {
		landed, err := p.completed(goal.Trailers)
		if err != nil {
			return "", fmt.Errorf("replay history check: %w", err)
		}
		if !landed {
			if err := dispatch(goal); err != nil {
				return "", err
			}
			return goQueueLanded, nil
		}
	}
	return goQueueAlreadyLanded, nil
}

func (p *pinnedGit) completed(trailers map[string]string) (bool, error) {
	expected := make(map[string]string, 3)
	for _, key := range []string{"Goal-Id", "Ambition-Id", "Contract-Hash"} {
		value := trailers[key]
		valid := gitPinTrailerID(value)
		if key == "Contract-Hash" {
			valid = gitLowerHex(value, 64)
		}
		if !valid {
			return false, fmt.Errorf("invalid contract trailer %s", key)
		}
		expected[key] = value
	}
	baseline, err := p.begin()
	if err != nil {
		return false, err
	}
	defer p.busy.Store(false)
	queue := []string{p.commit}
	seen := map[string]bool{p.commit: true}
	remaining := gitPinBudget
	for i := 0; i < len(queue); i++ {
		body, err := p.verified("commit", queue[i])
		if err != nil {
			return false, err
		}
		if len(body) > remaining {
			return false, fmt.Errorf("history byte limit exceeded")
		}
		remaining -= len(body)
		_, parents, message, err := commitBody(body)
		if err != nil {
			return false, err
		}
		if err := p.unchanged(baseline); err != nil {
			return false, err
		}
		output, err := p.git(false, []string{"interpret-trailers", "--parse", "--no-divider"}, message)
		if err != nil {
			return false, err
		}
		matched, err := trailerMatch(output, expected)
		if err != nil {
			return false, err
		}
		if err := p.unchanged(baseline); err != nil {
			return false, err
		}
		if matched {
			return true, nil
		}
		for _, parent := range parents {
			if seen[parent] {
				continue
			}
			if len(queue) == 4096 {
				return false, fmt.Errorf("history commit limit exceeded")
			}
			seen[parent] = true
			queue = append(queue, parent)
		}
	}
	return false, nil
}
