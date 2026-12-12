package main

import (
	"fmt"
	"reflect"
)

const (
	plannerPassFixtureMax   int64 = 9007199254740991
	plannerPassFixtureError       = "Invalid planner pass input"
)

func goPlannerPassFixture() error {
	before := PassView{AmbitionHash: "ambition", LandingTip: "tip"}
	changes := []struct {
		name string
		view PassView
	}{
		{"ambition", PassView{AmbitionHash: "next-ambition", LandingTip: "tip"}},
		{"landing tip", PassView{AmbitionHash: "ambition", LandingTip: "next-tip"}},
	}
	if err := checkPlannerPassDecisions(before, changes[0].view, changes[1].view); err != nil {
		return err
	}

	const (
		first      = `{"id":"first","title":" First ","acceptance":"Accept\nfirst","nonGoals":["Leave this alone"],"dependsOn":["already-landed"],"whyNow":"Start here","editableFiles":["a.go"],"contextFiles":[],"checks":[]}`
		second     = `{"id":"second","title":"Second","acceptance":"Accept second","nonGoals":[],"dependsOn":["first","already-landed"],"whyNow":"After first","editableFiles":["b.go"],"contextFiles":["a.go"],"checks":[]}`
		oneReply   = `{"goals":[` + first + `]}`
		twoReply   = `{"goals":[` + first + `,` + second + `]}`
		reuseReply = `{"goals":[{"id":"already-landed","title":" First ","acceptance":"Accept\nfirst","nonGoals":["Leave this alone"],"dependsOn":[],"whyNow":"Start here","editableFiles":["a.go"],"contextFiles":[],"checks":[]}]}`
		emptyReply = `{"goals":[],"reason":" No proposal\n yet "}`
	)
	ids := map[string]struct{}{"already-landed": {}}
	wantIDs := map[string]struct{}{"already-landed": {}}
	stale := PassOutcome{Kind: "stale"}
	invalid := PassOutcome{Kind: "invalid"}
	empty := PassOutcome{Kind: "empty", Reason: " No proposal\n yet "}

	checkReply := func(name string, after PassView, raw string, want PassOutcome) (PassOutcome, error) {
		got := settlePass(before, after, raw, ids)
		if !reflect.DeepEqual(ids, wantIDs) {
			return PassOutcome{}, fmt.Errorf("%s: settlePass changed existing IDs to %v", name, ids)
		}
		if !reflect.DeepEqual(got, want) {
			return PassOutcome{}, fmt.Errorf("%s: settlePass = %+v, want %+v", name, got, want)
		}
		return got, nil
	}
	for _, change := range changes {
		for _, reply := range []struct{ name, raw string }{
			{"valid reply", oneReply}, {"reused ID", reuseReply},
		} {
			if _, err := checkReply("changed "+change.name+"/"+reply.name, change.view, reply.raw, stale); err != nil {
				return err
			}
		}
	}

	// Use independent parser results as the snapshots for goal contents and order.
	expectedProposal := func(raw string, count int) (PassOutcome, error) {
		result, err := planProposals(raw, wantIDs)
		if err != nil || result.Reason != "" || len(result.Goals) != count {
			return PassOutcome{}, fmt.Errorf("fixture parser input for %d goal(s): got %+v, error %v", count, result, err)
		}
		return PassOutcome{Kind: "proposed", Goals: result.Goals}, nil
	}
	one, err := expectedProposal(oneReply, 1)
	if err != nil {
		return err
	}
	two, err := expectedProposal(twoReply, 2)
	if err != nil {
		return err
	}

	last := PassRecord{before.AmbitionHash, before.LandingTip, 100, 1}
	priors := []struct {
		name string
		last *PassRecord
	}{
		{"no prior", nil},
		{"matching prior", &last},
		{"different ambition", &PassRecord{changes[0].view.AmbitionHash, before.LandingTip, 100, 1}},
		{"different landing tip", &PassRecord{before.AmbitionHash, changes[1].view.LandingTip, 100, 1}},
	}
	const stamp int64 = 125
	checkRecord := func(name string, prior *PassRecord, outcome, snapshot PassOutcome, now, count int64, bad bool) error {
		var saved PassRecord
		if prior != nil {
			saved = *prior
		}
		got, err := recordPass(prior, before, outcome, now)
		if prior != nil && *prior != saved {
			return fmt.Errorf("%s: recordPass changed prior from %+v to %+v", name, saved, *prior)
		}
		if !reflect.DeepEqual(outcome, snapshot) {
			return fmt.Errorf("%s: recordPass changed outcome from %+v to %+v", name, snapshot, outcome)
		}
		if bad {
			if err == nil || err.Error() != plannerPassFixtureError {
				return fmt.Errorf("%s: recordPass error = %v, want %q", name, err, plannerPassFixtureError)
			}
			return nil
		}
		want := PassRecord{before.AmbitionHash, before.LandingTip, now, count}
		if err != nil || got != want {
			return fmt.Errorf("%s: recordPass = %+v, %v; want %+v, nil", name, got, err, want)
		}
		return nil
	}
	var proposed PassOutcome
	for _, tc := range []struct {
		name, raw      string
		after          PassView
		want           PassOutcome
		reset, carried int64
	}{
		{"stale", oneReply, changes[0].view, stale, 0, 1},
		{"malformed JSON", "{", before, invalid, 1, 2},
		{"reused ID", reuseReply, before, invalid, 1, 2},
		{"empty", emptyReply, before, empty, 1, 2},
		{"one goal", oneReply, before, one, 0, 0},
		{"two goals", twoReply, before, two, 0, 0},
	} {
		outcome, err := checkReply(tc.name, tc.after, tc.raw, tc.want)
		if err != nil {
			return err
		}
		if tc.name == "one goal" {
			proposed = outcome
		}
		for _, prior := range priors {
			count := tc.reset
			if prior.last == &last {
				count = tc.carried
			}
			if err := checkRecord(tc.name+"/"+prior.name, prior.last, outcome, tc.want, stamp, count, false); err != nil {
				return err
			}
		}
	}

	max := plannerPassFixtureMax
	if err := checkRecord("stale at time zero", nil, stale, stale, 0, 0, false); err != nil {
		return err
	}
	maxCount := PassRecord{before.AmbitionHash, before.LandingTip, -1, max}
	if err := checkRecord("empty at maximum time and count, ignoring negative finish", &maxCount, empty, empty, max, max+1, false); err != nil {
		return err
	}
	lateFinish := PassRecord{before.AmbitionHash, before.LandingTip, max + 1, 1}
	if err := checkRecord("stale, ignoring above-range finish", &lateFinish, stale, stale, stamp, 1, false); err != nil {
		return err
	}
	for _, n := range []int64{-1, max + 1} {
		if err := checkRecord(fmt.Sprintf("stale without prior, now=%d", n), nil, stale, stale, n, 0, true); err != nil {
			return err
		}
		for _, prior := range priors[1:] {
			bad := *prior.last
			bad.EmptyPasses = n
			name := fmt.Sprintf("proposed/%s, prior count=%d", prior.name, n)
			if err := checkRecord(name, &bad, proposed, one, stamp, 0, true); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkPlannerPassDecisions(before, changedAmbition, changedTip PassView) error {
	max := plannerPassFixtureMax
	last := PassRecord{before.AmbitionHash, before.LandingTip, 100, 1}
	capped, above, maxFinish, maxCount := last, last, last, last
	capped.EmptyPasses = 2
	above.EmptyPasses = 3
	maxFinish.FinishedAt = max
	maxCount.EmptyPasses = max
	settings := PassSettings{CooldownMS: 10, EmptyPassLimit: 2}
	zeroCooldown := PassSettings{EmptyPassLimit: 2}
	allowed := PassDecision{Allowed: true}
	limited := PassDecision{Reason: "empty-pass-limit"}
	cooldown := PassDecision{Reason: "cooldown", WakeAt: 110}
	check := func(name string, prior *PassRecord, view PassView, now int64, options PassSettings, want PassDecision, bad bool) error {
		var saved PassRecord
		if prior != nil {
			saved = *prior
		}
		got, err := passAllowed(prior, view, now, options)
		if prior != nil && *prior != saved {
			return fmt.Errorf("%s: passAllowed changed prior from %+v to %+v", name, saved, *prior)
		}
		if bad {
			if err == nil || err.Error() != plannerPassFixtureError {
				return fmt.Errorf("%s: passAllowed error = %v, want %q", name, err, plannerPassFixtureError)
			}
		} else if err != nil || got != want {
			return fmt.Errorf("%s: passAllowed = %+v, %v; want %+v, nil", name, got, err, want)
		}
		return nil
	}
	for _, tc := range []struct {
		name    string
		prior   *PassRecord
		view    PassView
		now     int64
		options PassSettings
		want    PassDecision
	}{
		{"no prior", nil, before, 0, settings, allowed},
		{"before cooldown expiry", &last, before, 109, settings, cooldown},
		{"at cooldown expiry", &last, before, 110, settings, allowed},
		{"zero cooldown at finish", &last, before, 100, zeroCooldown, allowed},
		{"zero cooldown before finish", &last, before, 99, zeroCooldown, PassDecision{Reason: "cooldown", WakeAt: 100}},
		{"at limit", &capped, before, 110, settings, limited},
		{"above limit", &above, before, 111, settings, limited},
		{"limit precedes cooldown", &capped, before, 109, settings, limited},
		{"maximum prior count at maximum limit", &maxCount, before, 110, PassSettings{10, max}, limited},
		{"changed ambition at expiry", &capped, changedAmbition, 110, settings, allowed},
		{"changed ambition before expiry", &capped, changedAmbition, 109, settings, cooldown},
		{"changed landing tip at expiry", &capped, changedTip, 110, settings, allowed},
		{"changed landing tip before expiry", &capped, changedTip, 109, settings, cooldown},
		{"maximum finish plus one", &maxFinish, before, max, PassSettings{1, max}, PassDecision{Reason: "cooldown", WakeAt: 9007199254740992}},
		{"maximum finish plus two rounds down", &maxFinish, before, max, PassSettings{2, max}, PassDecision{Reason: "cooldown", WakeAt: 9007199254740992}},
		{"maximum finish plus four rounds up", &maxFinish, before, max, PassSettings{4, max}, PassDecision{Reason: "cooldown", WakeAt: 9007199254740996}},
		{"maximum cooldown", &maxFinish, before, max, PassSettings{max, max}, PassDecision{Reason: "cooldown", WakeAt: 18014398509481982}},
	} {
		if err := check(tc.name, tc.prior, tc.view, tc.now, tc.options, tc.want, false); err != nil {
			return err
		}
	}

	for _, n := range []int64{-1, max + 1} {
		badFinish, badCount := capped, capped
		badFinish.FinishedAt = n
		badCount.EmptyPasses = n
		for _, tc := range []struct {
			field   string
			prior   *PassRecord
			now     int64
			options PassSettings
		}{
			{"now without prior", nil, n, settings},
			{"now with capped prior", &capped, n, settings},
			{"cooldown without prior", nil, 0, PassSettings{n, 2}},
			{"cooldown with capped prior", &capped, 109, PassSettings{n, 2}},
			{"limit without prior", nil, 0, PassSettings{10, n}},
			{"limit with capped prior", &capped, 109, PassSettings{10, n}},
			{"prior finish", &badFinish, 109, settings},
			{"prior count", &badCount, 109, settings},
		} {
			if err := check(fmt.Sprintf("%s=%d", tc.field, n), tc.prior, before, tc.now, tc.options, PassDecision{}, true); err != nil {
				return err
			}
		}
	}
	return check("zero limit without prior", nil, before, 0, PassSettings{CooldownMS: 10}, PassDecision{}, true)
}
