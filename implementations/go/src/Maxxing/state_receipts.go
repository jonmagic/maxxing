package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

const maxReceiptBytes = 1 << 20

var (
	attemptName = regexp.MustCompile(`^[0-9a-f]{32}$`)
	receiptName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$`)
)

func attemptPath(root, id string) (string, error) {
	if !attemptName.MatchString(id) {
		return "", fmt.Errorf("invalid attempt name: %q", id)
	}
	return filepath.Join(root, "evidence", id), nil
}

func receiptPath(root, id, name string, size int) (string, error) {
	if size < 0 || size > maxReceiptBytes {
		return "", errors.New("receipt exceeds size bound")
	}
	dir, err := attemptPath(root, id)
	if err != nil {
		return "", err
	}
	if !receiptName.MatchString(name) {
		return "", fmt.Errorf("invalid receipt basename: %q", name)
	}
	return filepath.Join(dir, name), nil
}

type queueAttempt struct {
	state    *queueState
	id       string
	evidence *os.Root
	root     *os.Root
}

func (s *queueState) newAttempt() (opened *queueAttempt, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.confirm(); err != nil {
		return nil, err
	}
	evidence, _, err := openPrivateRoot(s.root, "evidence", true)
	if err != nil {
		return nil, err
	}
	defer func() {
		if opened == nil {
			err = errors.Join(err, evidence.Close())
		}
	}()
	id, err := randomStateName()
	if err != nil {
		return nil, err
	}
	if err := s.confirm(); err != nil {
		return nil, err
	}
	if err := confirmStateDirectory(evidence, filepath.Join(s.path, "evidence")); err != nil {
		return nil, err
	}
	if err := evidence.Mkdir(id, 0700); err != nil {
		return nil, err
	}
	attempt, _, err := openPrivateRoot(evidence, id, false)
	if err != nil {
		return nil, err
	}
	created := &queueAttempt{state: s, id: id, evidence: evidence, root: attempt}
	if err := errors.Join(syncStateRoot(evidence), created.confirm()); err != nil {
		return nil, errors.Join(err, attempt.Close())
	}
	s.attempts[created] = struct{}{}
	return created, nil
}

func (a *queueAttempt) close() error {
	a.state.mu.Lock()
	defer a.state.mu.Unlock()
	return a.closeLocked()
}

func (a *queueAttempt) closeLocked() error {
	if a.root == nil {
		return nil
	}
	err := errors.Join(a.root.Close(), a.evidence.Close())
	a.root, a.evidence = nil, nil
	delete(a.state.attempts, a)
	return err
}

func (a *queueAttempt) confirm() error {
	if a.root == nil {
		return errors.New("attempt is closed")
	}
	if err := a.state.confirm(); err != nil {
		return err
	}
	// Validate the paths of the pinned roots before any mutation. On macOS
	// confirmStateDirectory uses F_GETPATH, which detects case-only renames.
	evidencePath := filepath.Join(a.state.path, "evidence")
	if err := confirmStateDirectory(a.evidence, evidencePath); err != nil {
		return err
	}
	return confirmStateDirectory(a.root, filepath.Join(evidencePath, a.id))
}

func (a *queueAttempt) writeReceipt(name string, data []byte) (err error) {
	a.state.mu.Lock()
	defer a.state.mu.Unlock()
	if err := a.confirm(); err != nil {
		return err
	}
	path, err := receiptPath(a.state.path, a.id, name, len(data))
	if err != nil {
		return err
	}
	f, err := openStateFile(a.root, name, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	if err := a.confirm(); err != nil {
		return err
	}
	if err := checkPrivateHandle(f, path, 0600, false); err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	return errors.Join(syncStateRoot(a.root), a.confirm(), checkPrivateHandle(f, path, 0600, false))
}

func goStateReceiptsFixture() error {
	const id = "0123456789abcdef0123456789abcdef"
	if path, err := receiptPath("/state", id, "receipt.json", maxReceiptBytes); err != nil || path != "/state/evidence/"+id+"/receipt.json" {
		return fmt.Errorf("unexpected receipt path %q: %v", path, err)
	}
	for _, invalid := range []string{"", id[:31], "A" + id[1:], "../" + id} {
		if _, err := attemptPath("/state", invalid); err == nil {
			return fmt.Errorf("accepted invalid attempt name %q", invalid)
		}
	}
	for _, invalid := range []string{"", ".", "..", "../receipt", "/receipt", `dir\receipt`, "receipt\x00", strings.Repeat("a", 256)} {
		if _, err := receiptPath("/state", id, invalid, 0); err == nil {
			return fmt.Errorf("accepted invalid receipt name %q", invalid)
		}
	}
	for _, size := range []int{-1, maxReceiptBytes + 1} {
		if _, err := receiptPath("/state", id, "receipt.json", size); err == nil {
			return fmt.Errorf("accepted invalid receipt size %d", size)
		}
	}
	return nil
}
