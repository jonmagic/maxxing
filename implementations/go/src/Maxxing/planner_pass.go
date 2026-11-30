package main

import "errors"

type PassView struct {
	AmbitionHash string
	LandingTip   string
}

type PassSettings struct {
	CooldownMS     int64
	EmptyPassLimit int64
}

type PassRecord struct {
	AmbitionHash string
	LandingTip   string
	FinishedAt   int64
	EmptyPasses  int64
}

type PassDecision struct {
	Allowed bool
	Reason  string
	WakeAt  int64
}

type PassOutcome struct {
	Kind   string
	Reason string
	Goals  []proposedGoal
}

const plannerPassMaxSafe = 1<<53 - 1

var errInvalidPlannerPassInput = errors.New("Invalid planner pass input")

func validPlannerPassNumber(n int64) bool {
	return n >= 0 && n <= plannerPassMaxSafe
}

func (r PassRecord) view() PassView {
	return PassView{AmbitionHash: r.AmbitionHash, LandingTip: r.LandingTip}
}

func passAllowed(last *PassRecord, view PassView, now int64, settings PassSettings) (PassDecision, error) {
	if !validPlannerPassNumber(now) || !validPlannerPassNumber(settings.CooldownMS) ||
		settings.EmptyPassLimit < 1 || settings.EmptyPassLimit > plannerPassMaxSafe ||
		(last != nil && (!validPlannerPassNumber(last.FinishedAt) || !validPlannerPassNumber(last.EmptyPasses))) {
		return PassDecision{}, errInvalidPlannerPassInput
	}
	if last == nil {
		return PassDecision{Allowed: true}, nil
	}
	if last.view() == view && last.EmptyPasses >= settings.EmptyPassLimit {
		return PassDecision{Reason: "empty-pass-limit"}, nil
	}

	// Round the sum as the reference does, even above the safe-integer range.
	wakeAt := int64(float64(last.FinishedAt) + float64(settings.CooldownMS))
	if now < wakeAt {
		return PassDecision{Reason: "cooldown", WakeAt: wakeAt}, nil
	}
	return PassDecision{Allowed: true}, nil
}

func settlePass(before, after PassView, raw string, existingIDs map[string]struct{}) PassOutcome {
	if before != after {
		return PassOutcome{Kind: "stale"}
	}
	result, err := planProposals(raw, existingIDs)
	if err != nil {
		return PassOutcome{Kind: "invalid"}
	}
	if result.Reason != "" {
		return PassOutcome{Kind: "empty", Reason: result.Reason}
	}
	return PassOutcome{Kind: "proposed", Goals: result.Goals}
}

func recordPass(last *PassRecord, before PassView, outcome PassOutcome, now int64) (PassRecord, error) {
	if !validPlannerPassNumber(now) || (last != nil && !validPlannerPassNumber(last.EmptyPasses)) {
		return PassRecord{}, errInvalidPlannerPassInput
	}
	var count int64
	if last != nil && last.view() == before {
		count = last.EmptyPasses
	}
	switch outcome.Kind {
	case "invalid", "empty":
		count++
	case "proposed":
		count = 0
	}
	return PassRecord{
		AmbitionHash: before.AmbitionHash,
		LandingTip:   before.LandingTip,
		FinishedAt:   now,
		EmptyPasses:  count,
	}, nil
}
