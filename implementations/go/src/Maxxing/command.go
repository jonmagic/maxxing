package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

type CommandOptions struct {
	Argv        []string
	Cwd         string
	Env         []string
	Stdin       []byte
	Timeout     time.Duration
	OutputLimit int
}

type CommandStatus string

const (
	CommandExited      CommandStatus = "exit"
	CommandSignaled    CommandStatus = "signal"
	CommandTimedOut    CommandStatus = "timeout"
	CommandOutputLimit CommandStatus = "output-limit"
	commandDrainGrace                = 250 * time.Millisecond
)

type CommandResult struct {
	Status         CommandStatus
	ExitCode       int // -1 when no exit code is available
	Signal         syscall.Signal
	Stdout, Stderr []byte
}

func (o CommandOptions) validate() error {
	if len(o.Argv) == 0 || !filepath.IsAbs(o.Argv[0]) || !filepath.IsAbs(o.Cwd) || strings.ContainsRune(o.Cwd, 0) || o.Env == nil || o.Timeout <= 0 || o.OutputLimit <= 0 {
		return errors.New("invalid command options")
	}
	for _, arg := range o.Argv {
		if strings.ContainsRune(arg, 0) {
			return errors.New("invalid command argument")
		}
	}
	seen := make(map[string]bool, len(o.Env))
	for _, entry := range o.Env {
		name, _, ok := strings.Cut(entry, "=")
		if !ok || name == "" || strings.ContainsRune(entry, 0) || seen[name] {
			return errors.New("invalid command environment")
		}
		seen[name] = true
	}
	return nil
}

type commandCapture struct {
	mu        sync.Mutex
	remaining int
	exceeded  chan struct{}
	streams   [2][]byte
}

type commandStream struct {
	capture *commandCapture
	index   int
}

func (s commandStream) Write(p []byte) (int, error) {
	c := s.capture
	c.mu.Lock()
	defer c.mu.Unlock()
	n := len(p)
	if n > c.remaining {
		n = c.remaining
		select {
		case <-c.exceeded:
		default:
			close(c.exceeded)
		}
	}
	c.streams[s.index] = append(c.streams[s.index], p[:n]...)
	c.remaining -= n
	return len(p), nil
}

func classifyCommand(reason CommandStatus, status syscall.WaitStatus) CommandResult {
	r := CommandResult{Status: reason, ExitCode: -1}
	if status.Exited() {
		r.ExitCode = status.ExitStatus()
		if r.Status == "" {
			r.Status = CommandExited
		}
	} else if status.Signaled() {
		r.Signal = status.Signal()
		if r.Status == "" {
			r.Status = CommandSignaled
		}
	}
	return r
}

func commandInput(input []byte) (*os.File, error) {
	if len(input) == 0 {
		return os.Open(os.DevNull)
	}
	file, err := os.CreateTemp("", "maxxing-stdin-")
	if err != nil {
		return nil, err
	}
	if err := os.Remove(file.Name()); err != nil {
		file.Close()
		return nil, err
	}
	if _, err := file.Write(input); err != nil {
		file.Close()
		return nil, err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func runCommand(o CommandOptions) (CommandResult, error) {
	unknown := CommandResult{ExitCode: -1}
	if err := o.validate(); err != nil {
		return unknown, err
	}
	input, err := commandInput(o.Stdin)
	if err != nil {
		return unknown, errors.New("command input setup failed")
	}
	defer input.Close()
	var readers, writers [2]*os.File
	for i := range readers {
		r, w, err := os.Pipe()
		if err != nil {
			return unknown, errors.New("command pipe setup failed")
		}
		readers[i], writers[i] = r, w
		defer r.Close()
		defer w.Close()
	}
	timer := time.NewTimer(o.Timeout)
	defer timer.Stop()
	proc, err := os.StartProcess(o.Argv[0], o.Argv, &os.ProcAttr{
		Dir: o.Cwd, Env: o.Env, Files: []*os.File{input, writers[0], writers[1]},
		Sys: &syscall.SysProcAttr{Setpgid: true},
	})
	if err != nil {
		return unknown, errors.New("command start failed")
	}
	deferRelease := true
	defer func() {
		if deferRelease {
			proc.Release()
		}
	}()
	capture := commandCapture{remaining: o.OutputLimit, exceeded: make(chan struct{})}
	result := func(reason CommandStatus, status *syscall.WaitStatus) CommandResult {
		capture.mu.Lock()
		defer capture.mu.Unlock()
		out := unknown
		out.Status = reason
		if status != nil {
			out = classifyCommand(reason, *status)
		}
		out.Stdout = bytes.Clone(capture.streams[0])
		out.Stderr = bytes.Clone(capture.streams[1])
		return out
	}
	readDone := make(chan error, len(readers))
	var failed error
	for i, r := range readers {
		if err := writers[i].Close(); err != nil {
			failed = errors.New("command output pipe setup failed")
		}
		go func(r *os.File, stream commandStream) {
			_, err := io.Copy(stream, r)
			readDone <- err
		}(r, commandStream{capture: &capture, index: i})
	}
	pending := len(readers)
	var reason CommandStatus
	deadline := timer.C
	exceeded := capture.exceeded
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	var cleanup *time.Timer
	var cleanupDeadline <-chan time.Time
	defer func() {
		if cleanup != nil {
			cleanup.Stop()
		}
	}()
	var status syscall.WaitStatus
	reaped := false
	for pending > 0 || !reaped {
		if reason == "" {
			select {
			case <-capture.exceeded:
				reason = CommandOutputLimit
			default:
			}
		}
		if cleanup == nil && (reason != "" || failed != nil) {
			// Only this loop reaps the leader. Before reaping, its PID and
			// process-group ID still refer to this command.
			if !reaped {
				if err := syscall.Kill(-proc.Pid, syscall.SIGKILL); err != nil && err != syscall.ESRCH {
					failed = errors.New("command process group could not be stopped")
				}
			}
			cleanup = time.NewTimer(commandDrainGrace)
			cleanupDeadline = cleanup.C
			deadline, exceeded = nil, nil
		}
		if !reaped && (pending == 0 || cleanup != nil) {
			pid, err := syscall.Wait4(proc.Pid, &status, syscall.WNOHANG, nil)
			if err != nil && err != syscall.EINTR {
				return result(reason, nil), errors.New("command reaping could not be confirmed")
			}
			reaped = pid == proc.Pid
			if reaped && pending == 0 {
				break
			}
		}
		select {
		case err := <-readDone:
			pending--
			if err != nil && failed == nil {
				failed = errors.New("command output could not be drained")
			}
		case <-deadline:
			reason = CommandTimedOut
		case <-exceeded:
			reason = CommandOutputLimit
		case <-cleanupDeadline:
			if reaped {
				return result(reason, &status), errors.New("command cleanup did not confirm pipe drainage")
			}
			// Hand off the unreaped leader after this loop has ceased
			// polling it. The caller receives a bounded failure.
			deferRelease = false
			go func() {
				_, _ = proc.Wait()
				_ = proc.Release()
			}()
			return result(reason, nil), errors.New("command cleanup did not confirm reaping")
		case <-ticker.C:
		}
	}
	if reason == "" {
		select {
		case <-capture.exceeded:
			reason = CommandOutputLimit
		default:
		}
	}
	return result(reason, &status), failed
}

func goCommandFixture() error {
	valid := CommandOptions{
		Argv: []string{"/fixture", ""}, Cwd: "/", Env: []string{"X=a=b"},
		Stdin: []byte{0, 255}, Timeout: time.Second, OutputLimit: 5,
	}
	if err := valid.validate(); err != nil {
		return err
	}
	for _, mutate := range []func(*CommandOptions){
		func(o *CommandOptions) { o.Argv = nil },
		func(o *CommandOptions) { o.Argv = []string{"fixture"} },
		func(o *CommandOptions) { o.Argv = []string{"/fixture", "\x00"} },
		func(o *CommandOptions) { o.Cwd = "." },
		func(o *CommandOptions) { o.Cwd = "/\x00" },
		func(o *CommandOptions) { o.Env = nil },
		func(o *CommandOptions) { o.Env = []string{"X=a", "X=b"} },
		func(o *CommandOptions) { o.Env = []string{"X=\x00"} },
		func(o *CommandOptions) { o.Env = []string{"X"} },
		func(o *CommandOptions) { o.Timeout = 0 },
		func(o *CommandOptions) { o.OutputLimit = -1 },
	} {
		invalid := valid
		mutate(&invalid)
		if invalid.validate() == nil {
			return errors.New("accepted invalid command options")
		}
	}
	c := commandCapture{remaining: valid.OutputLimit, exceeded: make(chan struct{})}
	out, errOut := commandStream{&c, 0}, commandStream{&c, 1}
	out.Write([]byte{0, 255})
	errOut.Write([]byte{254, 0, 253})
	select {
	case <-c.exceeded:
		return errors.New("exact output limit rejected")
	default:
	}
	out.Write([]byte{1})
	select {
	case <-c.exceeded:
	default:
		return errors.New("shared output limit not enforced")
	}
	if !bytes.Equal(c.streams[0], []byte{0, 255}) || !bytes.Equal(c.streams[1], []byte{254, 0, 253}) {
		return errors.New("binary output changed")
	}
	for _, tc := range []struct {
		reason, want CommandStatus
		status       syscall.WaitStatus
		code         int
		signal       syscall.Signal
	}{
		{"", CommandExited, 7 << 8, 7, 0},
		{"", CommandSignaled, syscall.WaitStatus(syscall.SIGTERM), -1, syscall.SIGTERM},
		{CommandTimedOut, CommandTimedOut, syscall.WaitStatus(syscall.SIGKILL), -1, syscall.SIGKILL},
		{CommandOutputLimit, CommandOutputLimit, 0, 0, 0},
	} {
		r := classifyCommand(tc.reason, tc.status)
		if r.Status != tc.want || r.ExitCode != tc.code || r.Signal != tc.signal {
			return errors.New("incorrect command status")
		}
	}
	return nil
}
