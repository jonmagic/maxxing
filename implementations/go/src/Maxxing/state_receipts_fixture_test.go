//go:build darwin

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAttemptConfirmationAfterMove(t *testing.T) {
	path := fixtureStatePath(t)
	err := withQueueState(path, func(s *queueState) error {
		a, err := s.newAttempt()
		if err != nil {
			return err
		}
		ev, err := s.root.OpenRoot("evidence")
		if err != nil {
			return err
		}
		defer ev.Close()
		data := []byte{0, 0xff, '\n'}
		if err := a.writeReceipt("before", data); err != nil {
			return err
		}
		if err := a.confirm(); err != nil {
			return err
		}
		if err := ev.Rename(a.id, "moved"); err != nil {
			return err
		}
		if err := a.confirm(); err == nil {
			t.Error("confirmation accepted moved attempt")
		}
		if err := ev.Rename("moved", a.id); err != nil {
			return err
		}
		if err := s.root.Rename("evidence", "moved"); err != nil {
			return err
		}
		if err := a.confirm(); err == nil {
			t.Error("confirmation accepted moved evidence directory")
		}
		if err := s.root.Rename("moved", "evidence"); err != nil {
			return err
		}
		if err := a.writeReceipt("after", data); err != nil {
			return err
		}
		received, err := os.ReadFile(filepath.Join(path, "evidence", a.id, "after"))
		if err == nil && !bytes.Equal(received, data) {
			t.Error("receipt bytes changed")
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestAttemptKeepsDirectoryAndClosesAtQueueExit(t *testing.T) {
	path := fixtureStatePath(t)
	var a *queueAttempt
	err := withQueueState(path, func(s *queueState) error {
		var err error
		a, err = s.newAttempt()
		if err != nil {
			return err
		}
		if err := a.evidence.Remove(a.id); err != nil {
			return err
		}
		if err := a.evidence.Mkdir(a.id, 0700); err != nil {
			return err
		}
		if err := a.writeReceipt("receipt", []byte("test")); err == nil {
			t.Fatal("receipt was accepted in the replacement directory")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.writeReceipt("late", nil); err == nil {
		t.Fatal("closed attempt accepted a receipt")
	}
	if err := a.close(); err != nil {
		t.Fatal(err)
	}
}

func TestReceiptWriteIsExclusiveAndBounded(t *testing.T) {
	err := withQueueState(fixtureStatePath(t), func(s *queueState) error {
		attempt, err := s.newAttempt()
		if err != nil {
			return err
		}
		data := bytes.Repeat([]byte{0, 0xff}, maxReceiptBytes/2)
		if err := attempt.writeReceipt("oversized", append(data, 0)); err == nil {
			t.Fatal("oversized receipt was accepted")
		}
		if _, err := attempt.root.Lstat("oversized"); !os.IsNotExist(err) {
			t.Fatalf("oversized receipt created an entry: %v", err)
		}
		if err := attempt.writeReceipt("receipt", data); err != nil {
			return err
		}
		names := []string{"receipt"}
		if _, err := attempt.root.Lstat("Receipt"); err == nil {
			names = append(names, "Receipt")
		} else if !os.IsNotExist(err) {
			return err
		}
		for _, name := range names {
			if err := attempt.writeReceipt(name, []byte("replacement")); err == nil {
				t.Fatalf("receipt accepted a second write under %q", name)
			}
		}
		saved, err := attempt.root.ReadFile("receipt")
		if err != nil {
			return err
		}
		if !bytes.Equal(saved, data) {
			t.Fatal("written receipt bytes changed")
		}
		if err := attempt.close(); err != nil {
			return err
		}
		if err := attempt.writeReceipt("closed", nil); err == nil {
			t.Fatal("manually closed attempt accepted a receipt")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestReceiptConfirmationRejectsCaseOnlyRename(t *testing.T) {
	err := withQueueState(fixtureStatePath(t), func(s *queueState) error {
		attempt, err := s.newAttempt()
		if err != nil {
			return err
		}
		const name = "receipt.json"
		path, err := receiptPath(s.path, attempt.id, name, 0)
		if err != nil {
			return err
		}
		file, err := openStateFile(attempt.root, name, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err != nil {
			return err
		}
		defer file.Close()
		if err := checkPrivateHandle(file, path, 0600, false); err != nil {
			return err
		}
		if err := attempt.root.Rename(name, "Receipt.json"); err != nil {
			return err
		}
		if err := checkPrivateHandle(file, path, 0600, false); err == nil {
			t.Fatal("case-only rename passed receipt confirmation")
		}
		alias, err := attempt.root.Lstat(name)
		if os.IsNotExist(err) {
			return nil // Also works on case-sensitive volumes.
		}
		if err != nil {
			return err
		}
		held, err := file.Stat()
		if err != nil {
			return err
		}
		if !os.SameFile(alias, held) {
			t.Fatal("case-insensitive lookup found a different file")
		}
		t.Log("case-insensitive lookup still resolved the original receipt descriptor")
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestReceiptDoesNotCreateUnderRenamedDirectory(t *testing.T) {
	for _, entry := range []string{"evidence", "attempt"} {
		t.Run(entry, func(t *testing.T) {
			err := withQueueState(fixtureStatePath(t), func(s *queueState) error {
				attempt, err := s.newAttempt()
				if err != nil {
					return err
				}
				parent, name, alias := s.root, "evidence", "Evidence"
				if entry == "attempt" {
					parent, name, alias = attempt.evidence, attempt.id, strings.ToUpper(attempt.id)
					if alias == name {
						alias += "-moved"
					}
				}
				if err := parent.Rename(name, alias); err != nil {
					return err
				}
				if err := attempt.writeReceipt("alias.json", []byte("blocked")); err == nil {
					t.Error("renamed directory accepted a receipt")
				}
				if _, err := attempt.root.Lstat("alias.json"); !os.IsNotExist(err) {
					t.Errorf("write created an entry under the renamed directory: %v", err)
				}
				return parent.Rename(alias, name)
			})
			if err != nil {
				t.Fatal(err)
			}
		})
	}
}
