package nostr_test

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	gonostr "github.com/nbd-wtf/go-nostr"

	"github.com/aliosmanmho/PeerPages/agent/internal/nostr"
	"github.com/aliosmanmho/PeerPages/agent/internal/nostr/fakerelay"
)

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelError}))
}

// signed builds a signed signaling event for the test.
func signed(t *testing.T, sk, recipient, content string) gonostr.Event {
	t.Helper()
	ev := nostr.NewSignalingEvent(recipient, content)
	if err := ev.Sign(sk); err != nil {
		t.Fatalf("it could not be signed: %v", err)
	}
	return ev
}

func keypair(t *testing.T) (sk, pub string) {
	t.Helper()
	sk = gonostr.GeneratePrivateKey()
	pub, err := gonostr.GetPublicKey(sk)
	if err != nil {
		t.Fatalf("the pubkey could not be generated: %v", err)
	}
	return sk, pub
}

func TestNormalizeURL(t *testing.T) {
	ok := map[string]string{
		"wss://relay.damus.io":   "wss://relay.damus.io",
		"wss://relay.damus.io/":  "wss://relay.damus.io",
		" wss://nos.lol ":        "wss://nos.lol",
		"ws://127.0.0.1:8080":    "ws://127.0.0.1:8080",
		"wss://a.example/nostr/": "wss://a.example/nostr",
		"wss://a.example#x":      "wss://a.example",
	}
	for in, want := range ok {
		got, err := nostr.NormalizeURL(in)
		if err != nil {
			t.Errorf("NormalizeURL(%q) error: %v", in, err)
			continue
		}
		if got != want {
			t.Errorf("NormalizeURL(%q) = %q, expected %q", in, got, want)
		}
	}

	for _, in := range []string{
		"", "   ", "relay.damus.io", "http://relay.damus.io",
		"https://relay.damus.io", "wss://", "ftp://x",
	} {
		if got, err := nostr.NormalizeURL(in); err == nil {
			t.Errorf("NormalizeURL(%q) should have been refused, returned: %q", in, got)
		}
	}
}

func TestNormalizeURLsDeduplicates(t *testing.T) {
	got, err := nostr.NormalizeURLs([]string{
		"wss://a.example", "wss://a.example/", "wss://b.example", "wss://a.example",
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(got, ",") != "wss://a.example,wss://b.example" {
		t.Errorf("the duplicates have to be removed, got: %v", got)
	}

	if _, err := nostr.NormalizeURLs(nil); err == nil {
		t.Error("an empty list should have been refused")
	}
}

func TestDefaultRelaysAreValid(t *testing.T) {
	got, err := nostr.NormalizeURLs(nostr.DefaultRelays)
	if err != nil {
		t.Fatalf("the default relay list is invalid: %v", err)
	}
	if len(got) < 3 {
		t.Errorf("BRIEF en az 3 relay istiyor, %d var", len(got))
	}
}

// Kind 25050 has to be in the ephemeral range, so relays do not store
// it.
func TestKindIsEphemeral(t *testing.T) {
	if nostr.KindSignaling < 20000 || nostr.KindSignaling >= 30000 {
		t.Errorf("kind %d is not in the ephemeral range (20000-29999)", nostr.KindSignaling)
	}
}

func TestSignalingEventShape(t *testing.T) {
	ev := nostr.NewSignalingEvent("abc123", "sifreli")
	if ev.Kind != nostr.KindSignaling {
		t.Errorf("kind %d", ev.Kind)
	}
	if ev.Content != "sifreli" {
		t.Errorf("content %q", ev.Content)
	}
	got, ok := nostr.RecipientOf(&ev)
	if !ok || got != "abc123" {
		t.Errorf("the recipient tag is wrong: %q %v", got, ok)
	}

	if _, ok := nostr.RecipientOf(nil); ok {
		t.Error("a nil event must return no recipient")
	}
	empty := gonostr.Event{}
	if _, ok := nostr.RecipientOf(&empty); ok {
		t.Error("an event with no tag must return no recipient")
	}
}

func TestShortPubKey(t *testing.T) {
	long := strings.Repeat("a", 64)
	got := nostr.ShortPubKey(long)
	if len(got) >= len(long) || !strings.Contains(got, "…") {
		t.Errorf("it has to be shortened, got: %q", got)
	}
	if nostr.ShortPubKey("short") != "short" {
		t.Error("a short value has to stay as it is")
	}
}

// --- with the fake relay ---

func TestPublishAndSubscribe(t *testing.T) {
	relay, err := fakerelay.Start(fakerelay.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := nostr.NewPool(ctx, nostr.Config{URLs: []string{relay.URL()}, Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close("test bitti")

	sk, _ := keypair(t)
	_, recipientPub := keypair(t)

	// Subscribe FIRST: an ephemeral event is not stored, so if you are
	// not listening you miss it.
	events := pool.Subscribe(ctx, nostr.SignalingFilter(recipientPub, time.Now().Add(-time.Minute)))
	time.Sleep(300 * time.Millisecond)

	ev := signed(t, sk, recipientPub, "merhaba-sifreli")
	report, err := pool.Publish(ctx, ev)
	if err != nil {
		t.Fatalf("Publish error: %v (%+v)", err, report)
	}
	if !report.Succeeded() || len(report.OK) != 1 {
		t.Fatalf("the publish report: %+v", report)
	}

	select {
	case got := <-events:
		if got.Content != "merhaba-sifreli" {
			t.Errorf("content: %q", got.Content)
		}
		if got.Kind != nostr.KindSignaling {
			t.Errorf("kind: %d", got.Kind)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("the event never reached the subscriber")
	}
}

// The filter must not bring back an event addressed to someone else.
func TestSubscribeFiltersByRecipient(t *testing.T) {
	relay, err := fakerelay.Start(fakerelay.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := nostr.NewPool(ctx, nostr.Config{URLs: []string{relay.URL()}, Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close("test bitti")

	sk, _ := keypair(t)
	_, mine := keypair(t)
	_, other := keypair(t)

	events := pool.Subscribe(ctx, nostr.SignalingFilter(mine, time.Now().Add(-time.Minute)))
	time.Sleep(300 * time.Millisecond)

	// An event addressed to someone else.
	if _, err := pool.Publish(ctx, signed(t, sk, other, "baskasina")); err != nil {
		t.Fatal(err)
	}
	// An event addressed to us.
	if _, err := pool.Publish(ctx, signed(t, sk, mine, "bana")); err != nil {
		t.Fatal(err)
	}

	select {
	case got := <-events:
		if got.Content != "bana" {
			t.Errorf("the filter leaked: %q", got.Content)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("no event arrived")
	}
}

// The hedged publish: even if one relay refuses, it succeeds once
// another accepts.
func TestPublishHedgedAcrossRelays(t *testing.T) {
	bad, err := fakerelay.Start(fakerelay.Options{RejectAll: true})
	if err != nil {
		t.Fatal(err)
	}
	defer bad.Close()
	good, err := fakerelay.Start(fakerelay.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer good.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := nostr.NewPool(ctx, nostr.Config{
		URLs:   []string{bad.URL(), good.URL()},
		Logger: quietLogger(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close("test bitti")

	sk, _ := keypair(t)
	_, pub := keypair(t)

	report, err := pool.Publish(ctx, signed(t, sk, pub, "x"))
	if err != nil {
		t.Fatalf("it should have succeeded once one relay accepted: %v (%+v)", err, report)
	}
	if len(report.OK) != 1 || len(report.Failed) != 1 {
		t.Errorf("report: %+v", report)
	}
}

// If no relay accepts it has to return an error.
func TestPublishFailsWhenAllReject(t *testing.T) {
	bad1, err := fakerelay.Start(fakerelay.Options{RejectAll: true})
	if err != nil {
		t.Fatal(err)
	}
	defer bad1.Close()
	bad2, err := fakerelay.Start(fakerelay.Options{RequireAuth: true})
	if err != nil {
		t.Fatal(err)
	}
	defer bad2.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := nostr.NewPool(ctx, nostr.Config{
		URLs:   []string{bad1.URL(), bad2.URL()},
		Logger: quietLogger(),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close("test bitti")

	sk, _ := keypair(t)
	_, pub := keypair(t)

	report, err := pool.Publish(ctx, signed(t, sk, pub, "x"))
	if err == nil {
		t.Fatalf("an error was expected, report: %+v", report)
	}
	if len(report.Failed) != 2 {
		t.Errorf("both relays should have failed: %+v", report)
	}
}

// BRIEF section 8: some relays may drop ephemeral events. Such a relay
// ACCEPTS the publish but does not forward it to subscribers; doctor has
// to catch that, while the pool has to count the publish as a success.
func TestEphemeralDroppingRelay(t *testing.T) {
	relay, err := fakerelay.Start(fakerelay.Options{DropEphemeral: true})
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := nostr.NewPool(ctx, nostr.Config{URLs: []string{relay.URL()}, Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close("test bitti")

	sk, _ := keypair(t)
	_, pub := keypair(t)

	events := pool.Subscribe(ctx, nostr.SignalingFilter(pub, time.Now().Add(-time.Minute)))
	time.Sleep(300 * time.Millisecond)

	if _, err := pool.Publish(ctx, signed(t, sk, pub, "dusurulecek")); err != nil {
		t.Fatalf("the publish should have been accepted: %v", err)
	}
	if len(relay.Published()) != 1 {
		t.Errorf("the event should have reached the relay: %d", len(relay.Published()))
	}

	select {
	case got := <-events:
		t.Errorf("a relay that drops ephemeral events should not have forwarded it: %q", got.Content)
	case <-time.After(2 * time.Second):
		// As expected: no event arrived.
	}
}

// An unsigned event has to be refused by the relay (so a bug that skips
// signing gets caught in the tests).
func TestUnsignedEventRejected(t *testing.T) {
	relay, err := fakerelay.Start(fakerelay.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := nostr.NewPool(ctx, nostr.Config{URLs: []string{relay.URL()}, Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close("test bitti")

	_, pub := keypair(t)
	unsigned := nostr.NewSignalingEvent(pub, "imzasiz")

	if _, err := pool.Publish(ctx, unsigned); err == nil {
		t.Error("an unsigned event should have been refused")
	}
}

func TestNewPoolValidation(t *testing.T) {
	ctx := context.Background()
	if _, err := nostr.NewPool(ctx, nostr.Config{URLs: []string{"wss://a.example"}}); err == nil {
		t.Error("a nil Logger should have been refused")
	}
	if _, err := nostr.NewPool(ctx, nostr.Config{Logger: quietLogger()}); err == nil {
		t.Error("an empty relay list should have been refused")
	}
	pool, err := nostr.NewPool(ctx, nostr.Config{
		URLs:   []string{"wss://a.example/", "wss://a.example"},
		Logger: quietLogger(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := pool.URLs(); len(got) != 1 {
		t.Errorf("the duplicates have to be removed: %v", got)
	}
}

// Only the exact "p" tag names the recipient, not one that merely starts
// with a p.
func TestRecipientIgnoresTagsThatStartWithP(t *testing.T) {
	ev := &gonostr.Event{Tags: gonostr.Tags{{"proxy", "wrong"}, {"p", "right"}}}

	if got, ok := nostr.RecipientOf(ev); !ok || got != "right" {
		t.Errorf("the recipient is %q (%v), expected %q", got, ok, "right")
	}
}
