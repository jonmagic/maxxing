package main

import (
	"errors"
	"os"
	"strings"
	"testing"
)

const recoverySource = goSourcePrefix + "conversion.go"

type recoveryLanding struct {
	fakeLanding
	readFailure error
	swaps       int
}

func (l *recoveryLanding) regularPaths() ([]string, error) {
	if l.readFailure != nil {
		return []string{recoverySource}, nil
	}
	return nil, nil
}

func (l *recoveryLanding) readBlob(path string) ([]byte, error) {
	if path == recoverySource && l.readFailure != nil {
		return nil, l.readFailure
	}
	return nil, os.ErrNotExist
}

func (l *recoveryLanding) compareAndSwap(old, next string) error {
	l.swaps++
	return l.fakeLanding.compareAndSwap(old, next)
}

// Exercise the whole attempt boundary, including cleanup after a rejection.
// Observe provider and ref effects rather than the dispatcher's error types.
func TestQueueRecovery(t *testing.T) {
	moved := errors.New("main advanced")
	closeFailed := errors.New("state close failed")
	unreadable := errors.New("source read failed")
	const accept = `{"accept":true,"reason":"Conversion is correct."}`
	const reject = `{"accept":false,"reason":"Conversion needs repair."}`
	for _, tc := range []struct {
		name                       string
		firstVerdict               string
		readErr, swapErr, closeErr error
		sessions, providers, swaps int
	}{
		{"moved-ref", accept, nil, moved, nil, 1, 2, 1},
		{"malformed-review", `{"accept":true}`, nil, nil, nil, 1, 2, 0},
		{"rejection-and-close-failure", reject, nil, nil, closeFailed, 1, 2, 0},
		{"preload-failure", "", unreadable, nil, nil, 1, 0, 0},
		{"successful-repair", reject, nil, nil, nil, 2, 4, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			land := &recoveryLanding{readFailure: tc.readErr}
			land.swapErr = tc.swapErr
			sessions, providers := 0, 0
			native := queueNative{
				session: func(_ string, run func(queueSession) error) error {
					sessions++
					err := run(&fakeSession{})
					if sessions == 1 {
						return errors.Join(err, tc.closeErr)
					}
					return err
				},
				infer: func(route queueRoute, _ string) (string, error) {
					providers++
					if route.Model == "builder" {
						return `{"edits":[{"path":"` + recoverySource + `","old":null,"new":"package main\n"}]}`, nil
					}
					if sessions == 1 {
						return tc.firstVerdict, nil
					}
					return accept, nil
				},
				scratch:  func() (string, func(), error) { return "/scratch", func() {}, nil },
				snapshot: func(string, map[string][]byte) (string, func(), error) { return "/snapshot", func() {}, nil },
				gate: func(string, map[string][]byte, []queueCheck, string, string) ([]gateResult, error) {
					return []gateResult{{kind: "build", passed: true}, {kind: "check", passed: true}}, nil
				},
			}
			goal := queuePendingGoal{
				Trailers: pinCheckExpected(), Land: land, Tip: strings.Repeat("d", 40),
				Contract: queueGoal{ID: "conversion", Title: "Convert units", EditableFiles: []string{recoverySource}},
				Runtime:  queueRuntime{RetryFailedCandidate: true, CopilotBuilder: queueRoute{Model: "builder"}, CopilotReviewer: queueRoute{Model: "reviewer"}},
			}
			err := dispatchWithRetry("/state", goal, native.dispatch)
			if sessions != tc.sessions || providers != tc.providers || land.swaps != tc.swaps {
				t.Fatalf("sessions/providers/swaps: got %d/%d/%d, want %d/%d/%d", sessions, providers, land.swaps, tc.sessions, tc.providers, tc.swaps)
			}
			if (err == nil) != (land.swaps == 1 && tc.swapErr == nil) {
				t.Fatalf("inconsistent landing result: %v", err)
			}
			for _, cause := range []error{tc.readErr, tc.swapErr, tc.closeErr} {
				if cause != nil && !errors.Is(err, cause) {
					t.Fatalf("missing cause %v in %v", cause, err)
				}
			}
			if tc.readErr != nil && !strings.Contains(err.Error(), recoverySource) {
				t.Fatalf("missing source path in %v", err)
			}
		})
	}
}
