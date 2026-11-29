//go:build darwin

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

func fixtureStatePath(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "state")
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestAdmissionRejectsBeforeCreatingLock(t *testing.T) {
	for _, name := range []string{"unrelated", "mode", "linked", "ACL"} {
		t.Run(name, func(t *testing.T) {
			state := fixtureStatePath(t)
			file := filepath.Join(state, reservationLedger)
			if name == "unrelated" {
				file = filepath.Join(state, "notes.txt")
			}
			if err := os.WriteFile(file, []byte("fixture"), 0600); err != nil {
				t.Fatal(err)
			}
			switch name {
			case "mode":
				if err := os.Chmod(file, 0644); err != nil {
					t.Fatal(err)
				}
			case "linked":
				if err := os.Link(file, filepath.Join(filepath.Dir(state), "link")); err != nil {
					t.Fatal(err)
				}
			case "ACL":
				if runtime.GOOS != "darwin" {
					t.Skip("Darwin ACLs")
				}
				if out, err := exec.Command("/bin/chmod", "+a", "everyone allow read", file).CombinedOutput(); err != nil {
					t.Fatalf("chmod ACL: %v %s", err, out)
				}
			}
			err := withQueueState(state, func(*queueState) error {
				t.Fatal("callback ran with unsafe state")
				return nil
			})
			if err == nil {
				t.Fatal("unsafe state accepted")
			}
			if _, err := os.Lstat(filepath.Join(state, "queue.lock")); !os.IsNotExist(err) {
				t.Fatalf("admission modified the directory: %v", err)
			}
		})
	}
}

func TestAdmissionSharesNonblockingLockWithRuby(t *testing.T) {
	state := fixtureStatePath(t)
	if err := os.WriteFile(filepath.Join(state, reservationLedger), nil, 0600); err != nil {
		t.Fatal(err)
	}
	err := withQueueState(state, func(s *queueState) error {
		check := exec.Command("/usr/bin/ruby", "--disable=gems", "-e",
			"File.open(ARGV.fetch(0), File::RDWR) { |f| exit(f.flock(File::LOCK_EX | File::LOCK_NB) ? 1 : 0) }",
			filepath.Join(state, "queue.lock"))
		check.Env = []string{"PATH=/usr/bin:/bin"}
		if out, err := check.CombinedOutput(); err != nil {
			t.Fatalf("Ruby missed the held Go lock: %v: %s", err, out)
		}
		return s.confirm()
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestAdmissionReportsLostLockAfterCallbackError(t *testing.T) {
	state := fixtureStatePath(t)
	callbackErr := errors.New("fixture callback failed")
	err := withQueueState(state, func(s *queueState) error {
		if err := s.root.Rename("queue.lock", "moved-lock"); err != nil {
			return err
		}
		return callbackErr
	})
	if !errors.Is(err, callbackErr) || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected callback and lock identity errors, got %v", err)
	}
}

func TestCanonicalLookupReturnsCurrentFile(t *testing.T) {
	path := fixtureStatePath(t)
	err := withQueueState(path, func(s *queueState) error {
		original, err := s.lock.Stat()
		if err != nil {
			return err
		}
		if err := s.root.Rename("queue.lock", "held-lock"); err != nil {
			return err
		}
		if err := s.root.WriteFile("queue.lock", nil, 0600); err != nil {
			return err
		}
		named, err := exactRootEntry(s.root, "queue.lock")
		if err != nil {
			return err
		}
		if os.SameFile(original, named) {
			t.Fatal("lookup returned the held file instead of its replacement")
		}
		if err := s.confirm(); err == nil {
			t.Fatal("replacement satisfied the held lock")
		}
		return s.root.Rename("held-lock", "queue.lock")
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestConfirmationRejectsLinkedLockAndMovedState(t *testing.T) {
	path := fixtureStatePath(t)
	err := withQueueState(path, func(s *queueState) error {
		lock := filepath.Join(path, "queue.lock")
		link := filepath.Join(filepath.Dir(path), "lock-link")
		if err := os.Link(lock, link); err != nil {
			return err
		}
		if err := s.confirm(); err == nil {
			t.Fatal("linked lock passed confirmation")
		}
		if err := os.Remove(link); err != nil {
			return err
		}
		moved := path + "-moved"
		if err := os.Rename(path, moved); err != nil {
			return err
		}
		if err := os.Mkdir(path, 0700); err != nil {
			return err
		}
		if err := os.WriteFile(lock, nil, 0600); err != nil {
			return err
		}
		if info, err := exactRootEntry(s.root, "queue.lock"); err != nil || info == nil {
			t.Fatalf("pinned root did not retain the original entry: %v", err)
		}
		if err := s.confirm(); err == nil {
			t.Fatal("moved state passed canonical confirmation")
		}
		if err := os.Remove(lock); err != nil {
			return err
		}
		if err := os.Remove(path); err != nil {
			return err
		}
		return os.Rename(moved, path)
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestHeldDescriptorReportsExactSpelling(t *testing.T) {
	path := fixtureStatePath(t)
	err := withQueueState(path, func(s *queueState) error {
		lock := filepath.Join(path, "queue.lock")
		if err := confirmHeldFilePath(s.lock, lock); err != nil {
			return err
		}
		if err := s.root.Rename("queue.lock", "QUEUE.LOCK"); err != nil {
			return err
		}
		if err := confirmHeldFilePath(s.lock, lock); err == nil {
			t.Fatal("case alias satisfied the held descriptor path")
		}
		if err := confirmHeldFilePath(s.lock, filepath.Join(path, "QUEUE.LOCK")); err != nil {
			return err
		}
		if err := s.root.Rename("QUEUE.LOCK", "queue.lock"); err != nil {
			return err
		}
		moved := path + "-descriptor"
		if err := os.Rename(path, moved); err != nil {
			return err
		}
		if err := confirmHeldFilePath(s.lock, lock); err == nil {
			t.Fatal("moved state satisfied the held descriptor path")
		}
		if err := confirmHeldFilePath(s.lock, filepath.Join(moved, "queue.lock")); err != nil {
			return err
		}
		return os.Rename(moved, path)
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestDirectoryIsStillPrivateAfterAdmissionScan(t *testing.T) {
	path := fixtureStatePath(t)
	if err := os.WriteFile(filepath.Join(path, reservationLedger), nil, 0600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := checkDedicatedState(root); err != nil {
		t.Fatal(err)
	}
	if err := confirmStateDirectory(root, path); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0755); err != nil {
		t.Fatal(err)
	}
	if err := confirmStateDirectory(root, path); err == nil {
		t.Fatal("directory that lost privacy passed the final admission check")
	}
	if _, err := os.Lstat(filepath.Join(path, "queue.lock")); !os.IsNotExist(err) {
		t.Fatalf("admission created a lock: %v", err)
	}
}

func TestSearchOnlyAncestorAndCanonicalParent(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	searchOnly := filepath.Join(root, "traverse")
	parent := filepath.Join(searchOnly, "Parent")
	if err := os.MkdirAll(parent, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(searchOnly, 0111); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(searchOnly, 0700) })
	path := filepath.Join(parent, "state")
	if err := withQueueState(path, func(s *queueState) error { return s.confirm() }); err != nil {
		t.Fatalf("valid private state below a search-only ancestor was rejected: %v", err)
	}
	alias := filepath.Join(searchOnly, "PARENT", "another-state")
	if err := withQueueState(alias, func(*queueState) error {
		t.Fatal("alias admitted")
		return nil
	}); err == nil {
		t.Fatal("noncanonical parent accepted")
	}
	if _, err := os.Lstat(filepath.Join(parent, "another-state")); !os.IsNotExist(err) {
		t.Fatalf("alias caused a write: %v", err)
	}
}

func TestACLQueryUsesHeldFileAfterPathReplacement(t *testing.T) {
	state := fixtureStatePath(t)
	name := filepath.Join(state, reservationLedger)
	file, err := os.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if out, err := exec.Command("/bin/chmod", "+a", "everyone allow read", name).CombinedOutput(); err != nil {
		t.Fatalf("chmod ACL: %v: %s", err, out)
	}
	if err := os.Rename(name, name+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := checkDarwinStateACL(file); err == nil {
		t.Fatal("read ACL from replacement path")
	}
	replacement, err := os.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer replacement.Close()
	if err := checkDarwinStateACL(replacement); err != nil {
		t.Fatal(err)
	}
}

func TestAdmissionWithManyRecognizedEntries(t *testing.T) {
	state := fixtureStatePath(t)
	for i := 0; i < 260; i++ {
		name := fmt.Sprintf("candidate-%032x", i)
		if err := os.Mkdir(filepath.Join(state, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := withQueueState(state, func(s *queueState) error { return s.confirm() }); err != nil {
		t.Fatal(err)
	}
}
