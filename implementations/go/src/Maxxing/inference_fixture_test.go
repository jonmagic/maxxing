package main

import (
	"os"
	"strings"
	"testing"
)

func TestInferenceFixture(t *testing.T) {
	if err := goInferenceFixture(); err != nil {
		t.Fatal(err)
	}
}

// Set MAXXING_LIVE_COPILOT_MODEL to a model your Copilot login offers to send
// one tool-free request through the real CLI. The test is skipped otherwise.
func TestLiveCopilotInference(t *testing.T) {
	model := os.Getenv("MAXXING_LIVE_COPILOT_MODEL")
	if model == "" {
		t.Skip("MAXXING_LIVE_COPILOT_MODEL is not set")
	}
	answer, err := runInference(queueRoute{Provider: "copilot", Model: model, Effort: "low"},
		"Reply with only the single lowercase word: ready")
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(answer) != "ready" {
		t.Fatalf("unexpected live answer %q", answer)
	}
}
