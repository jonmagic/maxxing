//go:build darwin

package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestLedgerRejectsReplacedTemporaryEntry(t *testing.T) {
	path := fixtureStatePath(t)
	err := withQueueState(path, func(s *queueState) error {
		const tmp = ".reservations-fixture"
		file, err := openStateFile(s.root, tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err != nil {
			return err
		}
		defer file.Close()
		exact, err := file.Stat()
		if err != nil {
			return err
		}
		if _, err := file.WriteString("first"); err != nil {
			return err
		}
		if err := file.Sync(); err != nil {
			return err
		}
		if err := s.root.Rename(tmp, "moved"); err != nil {
			return err
		}
		if err := s.root.WriteFile(tmp, []byte("replacement"), 0600); err != nil {
			return err
		}
		if err := s.publishLedger(tmp, exact, nil); err == nil {
			t.Fatal("replacement ledger was published")
		}
		if _, err := s.root.Lstat(reservationLedger); !os.IsNotExist(err) {
			t.Fatalf("rejected publication created a ledger: %v", err)
		}
		if err := s.root.Remove(tmp); err != nil {
			return err
		}
		if err := s.root.Rename("moved", tmp); err != nil {
			return err
		}
		if err := s.publishLedger(tmp, exact, nil); err != nil {
			return err
		}
		data, err := s.root.ReadFile(reservationLedger)
		if err == nil && string(data) != "first" {
			t.Fatalf("wrong ledger bytes: %q", data)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestLedgerPublicationRejectsLostLock(t *testing.T) {
	path := fixtureStatePath(t)
	err := withQueueState(path, func(s *queueState) error {
		const tmp = ".reservations-fixture"
		file, err := openStateFile(s.root, tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
		if err != nil {
			return err
		}
		defer file.Close()
		exact, err := file.Stat()
		if err != nil {
			return err
		}
		if _, err := file.WriteString("prepared"); err != nil {
			return err
		}
		if err := file.Sync(); err != nil {
			return err
		}
		if err := s.root.Rename("queue.lock", "old-lock"); err != nil {
			return err
		}
		if err := s.root.WriteFile("queue.lock", nil, 0600); err != nil {
			return err
		}
		if err := s.publishLedger(tmp, exact, nil); err == nil {
			t.Fatal("old lock holder published")
		}
		if _, err := s.root.Lstat(reservationLedger); !os.IsNotExist(err) {
			t.Fatalf("rejected publication created a ledger: %v", err)
		}
		if err := s.root.Rename("old-lock", "queue.lock"); err != nil {
			return err
		}
		return s.publishLedger(tmp, exact, nil)
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestStateSharesLockAndSerializesReservations(t *testing.T) {
	path := fixtureStatePath(t)
	err := withQueueState(path, func(s *queueState) error {
		check := exec.Command("/usr/bin/ruby", "--disable=gems", "-e",
			"File.open(ARGV.fetch(0), File::RDWR) { |f| exit(f.flock(File::LOCK_EX | File::LOCK_NB) ? 1 : 0) }",
			filepath.Join(path, "queue.lock"))
		check.Env = []string{"PATH=/usr/bin:/bin"}
		if out, err := check.CombinedOutput(); err != nil {
			t.Fatalf("Ruby did not observe the held Go lock: %v: %s", err, out)
		}

		const workers, limit = 8, 3
		now := time.Date(2026, 1, 2, 3, 4, 5, 100, time.UTC)
		var wg sync.WaitGroup
		results := make(chan bool, workers)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				claimed, err := s.reserveOpenAI(now, limit)
				if err != nil {
					t.Error(err)
				}
				results <- claimed
			}()
		}
		wg.Wait()
		close(results)
		count := 0
		for claimed := range results {
			if claimed {
				count++
			}
		}
		if count != limit {
			t.Fatalf("got %d reservations, want %d", count, limit)
		}
		data, err := s.root.ReadFile(reservationLedger)
		if err == nil && bytes.Count(data, []byte{'\n'}) != limit {
			t.Fatalf("wrong reservation count on disk: %q", data)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}
