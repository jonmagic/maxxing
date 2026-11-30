package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"time"
)

const (
	maxLedgerBytes   = 1 << 20
	ledgerTimeLayout = "2006-01-02T15:04:05.9999999Z07:00"
)

var ledgerTimestamp = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,7})?(Z|\+00:00)$`)

func (s *queueState) reserveOpenAI(now time.Time, limit int) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.confirm(); err != nil {
		return false, err
	}
	var data []byte
	var prior os.FileInfo
	f, err := openStateFile(s.root, reservationLedger, os.O_RDONLY)
	if err == nil {
		defer f.Close()
		prior, err = f.Stat()
		if err != nil {
			return false, err
		}
		data, err = io.ReadAll(io.LimitReader(f, maxLedgerBytes+1))
		if err != nil {
			return false, err
		}
	} else if !os.IsNotExist(err) {
		return false, err
	}
	return reserveFromLedger(data, now, limit, func(next []byte) error {
		if err := s.confirm(); err != nil {
			return err
		}
		if err := s.replaceLedger(next, prior); err != nil {
			return err
		}
		return s.confirm()
	})
}

func parseLedgerTime(line []byte) (time.Time, error) {
	if !ledgerTimestamp.Match(line) {
		return time.Time{}, errors.New("invalid reservation timestamp syntax")
	}
	return time.Parse(time.RFC3339Nano, string(line))
}

func reserveFromLedger(data []byte, now time.Time, limit int, persist func([]byte) error) (bool, error) {
	if len(data) > maxLedgerBytes || limit < 0 {
		return false, errors.New("oversized reservation ledger or negative allowance")
	}
	cutoff := now.Add(-24 * time.Hour)
	active := make([]byte, 0, len(data))
	count := 0
	for len(data) > 0 {
		line, rest, found := bytes.Cut(data, []byte{'\n'})
		if !found {
			return false, errors.New("reservation ledger lacks final newline")
		}
		stamp, err := parseLedgerTime(line)
		if err != nil {
			return false, fmt.Errorf("invalid reservation ledger: %w", err)
		}
		if stamp.After(cutoff) {
			active = append(active, data[:len(line)+1]...)
			count++
		}
		data = rest
	}
	if count >= limit {
		return false, nil
	}
	rounded := now.UTC().Truncate(100 * time.Nanosecond)
	if rounded.Before(now) {
		rounded = rounded.Add(100 * time.Nanosecond)
	}
	stamp := rounded.Format(ledgerTimeLayout)
	if _, err := parseLedgerTime([]byte(stamp)); err != nil {
		return false, fmt.Errorf("cannot represent reservation clock: %w", err)
	}
	if len(active)+len(stamp)+1 > maxLedgerBytes {
		return false, errors.New("reservation would exceed ledger size bound")
	}
	active = append(active, stamp...)
	active = append(active, '\n')
	if err := persist(active); err != nil {
		return false, fmt.Errorf("persist reservation: %w", err)
	}
	return true, nil
}

func randomStateName() (string, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(random[:]), nil
}

func (s *queueState) replaceLedger(data []byte, prior os.FileInfo) (err error) {
	root := s.root
	id, err := randomStateName()
	if err != nil {
		return err
	}
	tmp := ".reservations-" + id
	f, err := openStateFile(root, tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	prepared, err := f.Stat()
	if err != nil {
		return err
	}
	defer func() {
		if confirmStateEntry(root, tmp, prepared, 0600, false) == nil {
			err = errors.Join(err, root.Remove(tmp))
		}
	}()
	if _, err := f.Write(data); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	return s.publishLedger(tmp, prepared, prior)
}

func (s *queueState) publishLedger(tmp string, prepared, prior os.FileInfo) error {
	root := s.root
	if prior == nil {
		if _, err := exactRootEntry(root, reservationLedger); !os.IsNotExist(err) {
			return errors.New("reservation ledger unexpectedly exists")
		}
	} else if err := confirmStateEntry(root, reservationLedger, prior, 0600, false); err != nil {
		return err
	}
	if err := confirmStateEntry(root, tmp, prepared, 0600, false); err != nil {
		return err
	}
	// Recheck the original lock after preparing the file and just before publishing it.
	if err := s.confirm(); err != nil {
		return err
	}
	if err := root.Rename(tmp, reservationLedger); err != nil {
		return err
	}
	return errors.Join(syncStateRoot(root), confirmStateEntry(root, reservationLedger, prepared, 0600, false))
}

func goStateLedgerFixture() error {
	for _, text := range []string{
		"2026-01-02T00:00:00Z", "2026-01-02T00:00:00.1Z", "2026-01-02T00:00:00.1234567+00:00",
	} {
		if _, err := parseLedgerTime([]byte(text)); err != nil {
			return fmt.Errorf("valid timestamp %q: %w", text, err)
		}
	}
	for _, text := range []string{
		"2026-02-30T00:00:00Z", "2026-01-02T00:00:00.12345678Z", "2026-01-02T00:00:00+01:00",
		"2026-01-02T00:00:00-00:00", "2026-01-02T00:00:00,1Z", "2026-01-02T00:00:00Z\r", "2026-01-02T0:00:00Z",
	} {
		if _, err := parseLedgerTime([]byte(text)); err == nil {
			return fmt.Errorf("accepted invalid timestamp %q", text)
		}
	}
	now := time.Date(2026, 1, 3, 0, 0, 0, 123456700, time.UTC)
	const expired = "2026-01-02T00:00:00.1234567Z\n"
	const active = "2026-01-02T00:00:00.1234568+00:00\n"
	var persisted []byte
	claimed, err := reserveFromLedger([]byte(expired+active), now, 2, func(data []byte) error {
		persisted = append([]byte(nil), data...)
		return nil
	})
	if err != nil || !claimed || string(persisted) != active+"2026-01-03T00:00:00.1234567Z\n" {
		return fmt.Errorf("unexpected reservation result: claimed=%t bytes=%q error=%v", claimed, persisted, err)
	}
	precise := time.Date(2026, 1, 2, 0, 0, 0, 99, time.UTC)
	var conservative []byte
	if ok, err := reserveFromLedger(nil, precise, 1, func(data []byte) error {
		conservative = bytes.Clone(data)
		return nil
	}); err != nil || !ok || string(conservative) != "2026-01-02T00:00:00.0000001Z\n" {
		return fmt.Errorf("reservation was not rounded conservatively: %v", err)
	}
	if ok, err := reserveFromLedger(conservative, precise.Truncate(time.Second).Add(24*time.Hour), 1, func([]byte) error {
		return errors.New("capacity released early")
	}); err != nil || ok {
		return fmt.Errorf("reservation aged out early: %v", err)
	}
	writes := 0
	unexpectedWrite := func([]byte) error {
		writes++
		return errors.New("unexpected persistence")
	}
	for _, tc := range []struct {
		data    []byte
		limit   int
		wantErr bool
	}{
		{nil, 0, false},
		{persisted, 2, false},
		{[]byte(expired[:len(expired)-1]), 1, true},
		{[]byte(active + "\xff\n"), 0, true},
		{make([]byte, maxLedgerBytes+1), 1, true},
	} {
		claimed, err := reserveFromLedger(tc.data, now, tc.limit, unexpectedWrite)
		if claimed || (err != nil) != tc.wantErr || writes != 0 {
			return fmt.Errorf("unexpected result for ledger size %d and allowance %d: claimed=%t error=%v writes=%d", len(tc.data), tc.limit, claimed, err, writes)
		}
	}
	failure := errors.New("unconfirmed write")
	if claimed, err := reserveFromLedger(nil, now, 1, func([]byte) error { return failure }); claimed || !errors.Is(err, failure) {
		return errors.New("unconfirmed persistence reported as a reservation")
	}
	return nil
}
