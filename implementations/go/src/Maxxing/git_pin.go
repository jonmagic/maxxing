package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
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
		return nil, fmt.Errorf("path is not a pinned regular file: %q", path)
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
	goQueueAlreadyLanded   = "already-landed"
	goQueueDispatchPending = "dispatch-pending"
)

var queuePin = pinGit

var errQueueDispatchUnimplemented = errors.New("native dispatch is not implemented")

// queuePendingGoal pairs a goal's identity trailers with its full manifest contract.
// The single-goal queue command knows only the trailers, so Contract is zero there.
// Runtime carries the manifest-level execution settings and is zero for the single-goal queue command.
type queuePendingGoal struct {
	Trailers map[string]string
	Contract queueGoal
	Runtime  queueRuntime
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
// builder/reviewer wiring is not part of this command yet,
// so the default fails instead of reporting pending work.
var queueDispatch = unimplementedQueueDispatch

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
	file, err := os.Open(manifestPath)
	if err != nil {
		return "", err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxManifestBytes+1))
	if err != nil {
		return "", err
	}
	return runQueueManifestBytes(store, stateDirectory, data)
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
	return p.replayDispatch(func(goal queuePendingGoal) error {
		if err := queueDispatch(stateDirectory, goal); err != nil {
			return fmt.Errorf("pending goal id=%s ambitionId=%s: %w", goal.Trailers["Goal-Id"], goal.Trailers["Ambition-Id"], err)
		}
		return nil
	}, goals...)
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
			return goQueueDispatchPending, nil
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
