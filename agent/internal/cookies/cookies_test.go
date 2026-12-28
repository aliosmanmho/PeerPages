package cookies

import (
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"testing"
	"time"
)

const (
	ada   = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	brook = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	cem   = "cccccccccccccccccccccccccccccccc"
)

func site(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func home(t *testing.T) *url.URL { return site(t, "http://localhost:3000/") }

func put(jar http.CookieJar, u *url.URL, c *http.Cookie) { jar.SetCookies(u, []*http.Cookie{c}) }

// value is the named cookie's value as the site would receive it, "" when
// it would not.
func value(jar http.CookieJar, u *url.URL, name string) string {
	for _, c := range jar.Cookies(u) {
		if c.Name == name {
			return c.Value
		}
	}
	return ""
}

// clock is a hand-turned clock.
type clock struct{ now time.Time }

func (c *clock) read() time.Time { return c.now }

func newClock() *clock { return &clock{now: time.Date(2026, 12, 25, 9, 0, 0, 0, time.UTC)} }

func TestSameVisitorSameJar(t *testing.T) {
	s := New(Config{})
	jar, release := s.Acquire(ada, "default")
	put(jar, home(t), &http.Cookie{Name: "session", Value: "1"})
	release()

	again, release := s.Acquire(ada, "default")
	defer release()
	if got := value(again, home(t), "session"); got != "1" {
		t.Errorf("a returning visitor lost the cookie, got: %q", got)
	}
}

func TestVisitorsAndTargetsAreApart(t *testing.T) {
	s := New(Config{})
	jar, release := s.Acquire(ada, "default")
	defer release()
	put(jar, home(t), &http.Cookie{Name: "session", Value: "1"})

	for name, key := range map[string][2]string{
		"another visitor": {brook, "default"},
		"another target":  {ada, "admin"},
	} {
		other, releaseOther := s.Acquire(key[0], key[1])
		if got := value(other, home(t), "session"); got != "" {
			t.Errorf("%s sees the cookie: %q", name, got)
		}
		releaseOther()
	}
}

func TestEmptyVisitorIsNeverShared(t *testing.T) {
	s := New(Config{})
	first, release := s.Acquire("", "default")
	defer release()
	put(first, home(t), &http.Cookie{Name: "session", Value: "1"})

	second, release2 := s.Acquire("", "default")
	defer release2()
	if got := value(second, home(t), "session"); got != "" {
		t.Errorf("two visitors without an id share a jar: %q", got)
	}
}

// The target is almost always plain http on localhost, while an app behind
// TLS in production marks its cookies Secure.
func TestSecureCookieOnHTTPTarget(t *testing.T) {
	jar, release := New(Config{}).Acquire(ada, "default")
	defer release()
	put(jar, home(t), &http.Cookie{Name: "session", Value: "1", Secure: true})
	if got := value(jar, home(t), "session"); got != "1" {
		t.Errorf("a Secure cookie was lost, got: %q", got)
	}
}

func TestDomainAttributeIsDropped(t *testing.T) {
	jar, release := New(Config{}).Acquire(ada, "default")
	defer release()
	c := &http.Cookie{Name: "session", Value: "1", Domain: "example.com"}
	put(jar, home(t), c)
	if got := value(jar, home(t), "session"); got != "1" {
		t.Errorf("a cookie with a Domain was lost, got: %q", got)
	}
	if c.Domain != "example.com" {
		t.Error("the caller's cookie was modified")
	}
}

func TestPathIsHonoured(t *testing.T) {
	jar, release := New(Config{}).Acquire(ada, "default")
	defer release()
	put(jar, home(t), &http.Cookie{Name: "scoped", Value: "1", Path: "/admin"})
	if got := value(jar, home(t), "scoped"); got != "" {
		t.Errorf("a cookie for /admin was sent to /: %q", got)
	}
	if got := value(jar, site(t, "http://localhost:3000/admin/x"), "scoped"); got != "1" {
		t.Errorf("a cookie for /admin did not reach it: %q", got)
	}
}

func TestExpiredCookieIsRemoved(t *testing.T) {
	jar, release := New(Config{}).Acquire(ada, "default")
	defer release()
	put(jar, home(t), &http.Cookie{Name: "session", Value: "1"})
	put(jar, home(t), &http.Cookie{Name: "session", MaxAge: -1})
	if got := jar.Cookies(home(t)); len(got) != 0 {
		t.Errorf("signing out left %d cookie(s)", len(got))
	}
}

func TestIdleJarExpires(t *testing.T) {
	ck := newClock()
	s := New(Config{Now: ck.read})
	idle, release := s.Acquire(ada, "default")
	put(idle, home(t), &http.Cookie{Name: "session", Value: "1"})
	held, releaseHeld := s.Acquire(brook, "default")
	defer releaseHeld()
	put(held, home(t), &http.Cookie{Name: "session", Value: "2"})

	// The time spent connected does not count as idle.
	ck.now = ck.now.Add(30 * time.Hour)
	release()
	ck.now = ck.now.Add(DefaultIdleTTL - time.Second)
	again, release := s.Acquire(ada, "default")
	if got := value(again, home(t), "session"); got != "1" {
		t.Fatalf("the jar expired too early, got: %q", got)
	}
	release()

	ck.now = ck.now.Add(DefaultIdleTTL + time.Second)
	again, release = s.Acquire(ada, "default")
	defer release()
	if got := value(again, home(t), "session"); got != "" {
		t.Errorf("an idle jar outlived its time: %q", got)
	}
	still, releaseStill := s.Acquire(brook, "default")
	defer releaseStill()
	if got := value(still, home(t), "session"); got != "2" {
		t.Errorf("a jar in use expired, got: %q", got)
	}
}

func TestEvictsLeastRecentlyUsedIdle(t *testing.T) {
	ck := newClock()
	s := New(Config{MaxJars: 2, Now: ck.read})
	held, releaseHeld := s.Acquire(ada, "default") // the oldest, but in use
	defer releaseHeld()
	put(held, home(t), &http.Cookie{Name: "session", Value: "1"})
	ck.now = ck.now.Add(time.Minute)
	idle, release := s.Acquire(brook, "default")
	put(idle, home(t), &http.Cookie{Name: "session", Value: "2"})
	release()
	ck.now = ck.now.Add(time.Minute)

	_, releaseThird := s.Acquire(cem, "default")
	releaseThird()

	stillHeld, r1 := s.Acquire(ada, "default")
	defer r1()
	if got := value(stillHeld, home(t), "session"); got != "1" {
		t.Errorf("a jar in use was evicted, got: %q", got)
	}
	evicted, r2 := s.Acquire(brook, "default")
	defer r2()
	if got := value(evicted, home(t), "session"); got != "" {
		t.Errorf("the oldest idle jar was kept: %q", got)
	}
}

// A page reconnects before the agent notices that the old tunnel is gone, so
// for a while two sessions hold one jar.
func TestOverlappingSessions(t *testing.T) {
	ck := newClock()
	s := New(Config{MaxJars: 1, Now: ck.read})
	jar, releaseOld := s.Acquire(ada, "default")
	put(jar, home(t), &http.Cookie{Name: "session", Value: "1"})
	_, releaseNew := s.Acquire(ada, "default")
	defer releaseNew()
	releaseOld()
	releaseOld() // must not count for the new session

	ck.now = ck.now.Add(2 * DefaultIdleTTL)
	_, releaseOther := s.Acquire(brook, "default")
	defer releaseOther()

	again, release := s.Acquire(ada, "default")
	defer release()
	if got := value(again, home(t), "session"); got != "1" {
		t.Errorf("closing the old session lost the jar, got: %q", got)
	}
}

func TestConcurrentUse(t *testing.T) {
	s := New(Config{MaxJars: 4})
	u := home(t)
	// Held throughout: released by everyone at once it may be evicted, which
	// is not what is measured here.
	held, releaseHeld := s.Acquire(ada, "default")
	defer releaseHeld()
	var wg sync.WaitGroup
	for i := range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := range 50 {
				jar, release := s.Acquire(ada, "default")
				put(jar, u, &http.Cookie{Name: fmt.Sprintf("c%d", i), Value: fmt.Sprint(n)})
				_ = jar.Cookies(u)
				_, releaseOther := s.Acquire(fmt.Sprintf("%032x", i), "default")
				releaseOther()
				release()
			}
		}()
	}
	wg.Wait()
	if got := len(held.Cookies(u)); got != 16 {
		t.Errorf("16 cookies expected, got %d", got)
	}
}
