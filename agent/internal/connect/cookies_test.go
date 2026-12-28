package connect_test

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aliosmanmho/PeerPages/agent/internal/connect"
	"github.com/aliosmanmho/PeerPages/agent/internal/cookies"
	"github.com/aliosmanmho/PeerPages/agent/internal/identity"
	"github.com/aliosmanmho/PeerPages/agent/internal/nostr"
	"github.com/aliosmanmho/PeerPages/agent/internal/nostr/fakerelay"
	"github.com/aliosmanmho/PeerPages/agent/internal/signaling"
	"github.com/aliosmanmho/PeerPages/agent/internal/tunnel"
)

// These tests check WHICH jar a session gets. The jar's own rules are in
// internal/cookies, and what travels with a request in internal/proxy.

const (
	adaVID   = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	brookVID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// cookieAgent is an agent that hands out the jar each session was given.
type cookieAgent struct {
	*agentFixture
	proxyJars chan http.CookieJar
	wsJars    chan http.CookieJar
}

func startCookieAgent(t *testing.T, store *cookies.Store, logger *slog.Logger) *cookieAgent {
	t.Helper()

	relay, err := fakerelay.Start(fakerelay.Options{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(relay.Close)

	id, err := identity.Generate()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	pool, err := nostr.NewPool(ctx, nostr.Config{URLs: []string{relay.URL()}, Logger: quietLogger()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool.Close("the test is over") })

	a := &cookieAgent{
		proxyJars: make(chan http.CookieJar, 8),
		wsJars:    make(chan http.CookieJar, 8),
	}
	acceptor, err := connect.New(connect.Config{
		Identity: id,
		Pool:     pool,
		NewProxy: func(_ string, jar http.CookieJar) (tunnel.Proxy, error) {
			a.proxyJars <- jar
			return echoProxy{}, nil
		},
		NewWSDialer: func(_ string, jar http.CookieJar) (tunnel.WSDialer, error) {
			a.wsJars <- jar
			return nil, nil
		},
		Cookies:       store,
		Targets:       []string{"default"},
		MaxSessions:   4,
		MaxConcurrent: 8,
		MaxBody:       1 << 20,
		Logger:        logger,
	})
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = acceptor.Run(ctx) }()
	time.Sleep(500 * time.Millisecond) // see startAgent
	a.agentFixture = &agentFixture{acceptor: acceptor, id: id, relayURL: relay.URL(), cancel: cancel}
	return a
}

// arrive sends an offer and returns the jar the session was given.
func (a *cookieAgent) arrive(t *testing.T, vid string) (*visitor, http.CookieJar) {
	t.Helper()
	v := newVisitor(t, a.agentFixture, "")
	v.vid = vid
	v.offer()
	select {
	case jar := <-a.proxyJars:
		if ws := <-a.wsJars; ws != jar {
			t.Fatal("the WebSocket bridge got another jar than the proxy")
		}
		if jar == nil {
			t.Fatal("the session got no jar")
		}
		return v, jar
	case <-time.After(settle):
		t.Fatal("the session was not set up")
		return nil, nil
	}
}

var siteURL = &url.URL{Scheme: "http", Host: "localhost:3000", Path: "/"}

func signIn(jar http.CookieJar) {
	jar.SetCookies(siteURL, []*http.Cookie{{Name: "session", Value: "1"}})
}

func signedIn(jar http.CookieJar) bool { return len(jar.Cookies(siteURL)) > 0 }

// newVisitor makes a new keypair and a new sid, which is exactly what a
// reconnecting page does.
func TestReconnectKeepsJar(t *testing.T) {
	a := startCookieAgent(t, nil, quietLogger())
	_, jar := a.arrive(t, adaVID)
	signIn(jar)
	if _, again := a.arrive(t, adaVID); !signedIn(again) {
		t.Error("a reconnecting visitor was signed out")
	}
}

func TestVisitorsDoNotShareJar(t *testing.T) {
	a := startCookieAgent(t, nil, quietLogger())
	_, jar := a.arrive(t, adaVID)
	signIn(jar)
	if _, other := a.arrive(t, brookVID); signedIn(other) {
		t.Error("another visitor got the session")
	}
	if _, anonymous := a.arrive(t, ""); signedIn(anonymous) {
		t.Error("a visitor without an id got the session")
	}
}

type turnedClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *turnedClock) read() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *turnedClock) turn(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func TestReleaseOnDrop(t *testing.T) {
	clock := &turnedClock{now: time.Now()}
	store := cookies.New(cookies.Config{Now: clock.read})
	a := startCookieAgent(t, store, quietLogger())
	v, jar := a.arrive(t, adaVID)
	signIn(jar)

	clock.turn(2 * cookies.DefaultIdleTTL)
	during, release := store.Acquire(adaVID, "default")
	if !signedIn(during) {
		t.Fatal("the jar expired while its session was open")
	}
	release()

	v.send(signaling.Msg{Type: signaling.TypeBye, SID: v.sid, Reason: "visitor-left"})
	deadline := time.Now().Add(settle)
	for a.acceptor.SessionCount() > 0 {
		if time.Now().After(deadline) {
			t.Fatal("the bye did not close the session")
		}
		time.Sleep(20 * time.Millisecond)
	}

	clock.turn(2 * cookies.DefaultIdleTTL)
	after, release := store.Acquire(adaVID, "default")
	defer release()
	if signedIn(after) {
		t.Error("the closed session still holds the jar")
	}
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func TestVisitorIDIsNotLogged(t *testing.T) {
	var out lockedBuffer
	a := startCookieAgent(t, nil,
		slog.New(slog.NewTextHandler(&out, &slog.HandlerOptions{Level: slog.LevelDebug})))
	v, _ := a.arrive(t, adaVID)

	refused := newVisitor(t, a.agentFixture, "")
	refused.vid, refused.target = brookVID, "missing"
	refused.offer()
	if msg, ok := refused.nextSignaling(settle); !ok || msg.Type != signaling.TypeBye {
		t.Fatalf("a bye was expected, got: %v", msg.Type)
	}

	log := out.String()
	if !strings.Contains(log, v.sid) {
		t.Fatal("the log does not mention the session, so this test proves nothing")
	}
	if strings.Contains(log, adaVID) || strings.Contains(log, brookVID) {
		t.Error("the log contains a visitor id")
	}
}
