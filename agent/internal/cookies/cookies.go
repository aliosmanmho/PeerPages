// Package cookies keeps the local site's cookies on behalf of the visitors.
//
// Why the agent and not the browser: a Service Worker answers with a
// synthesized Response, and browsers ignore Set-Cookie on those. Keeping
// them here also means a sign-in cookie never leaves the owner's machine.
//
// A jar belongs to a visitor id AND a target. The visitor id is a
// credential (protocol/signaling.md), so nothing in this package logs it.
package cookies

import (
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"sync"
	"time"
)

const (
	// DefaultMaxJars is how many jars are kept. The visitor is untrusted and
	// chooses the id, so an unbounded store would be a memory leak on
	// request.
	DefaultMaxJars = 64
	// DefaultIdleTTL is how long a jar nobody is connected with is kept.
	DefaultIdleTTL = 24 * time.Hour
)

// Config is the store configuration; zero values mean the defaults.
type Config struct {
	MaxJars int
	IdleTTL time.Duration
	// Now is the clock; time.Now when nil.
	Now func() time.Time
}

// Store hands out the jars. It is safe for concurrent use.
type Store struct {
	cfg Config

	mu   sync.Mutex
	jars map[key]*entry
}

type key struct{ visitorID, target string }

type entry struct {
	jar http.CookieJar
	// refs is how many live sessions hold the jar. More than one is normal:
	// a page reconnects before the agent notices the old tunnel is gone.
	refs int
	// idleSince only means anything while refs is 0.
	idleSince time.Time
}

// New builds an empty store.
func New(cfg Config) *Store {
	if cfg.MaxJars < 1 {
		cfg.MaxJars = DefaultMaxJars
	}
	if cfg.IdleTTL <= 0 {
		cfg.IdleTTL = DefaultIdleTTL
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	return &Store{cfg: cfg, jars: map[key]*entry{}}
}

// Acquire returns the visitor's jar for the target, creating it when needed.
//
// release must be called when the session ends; calling it again does
// nothing. With no visitor id the jar is fresh and is never stored: it lives
// as long as that one session.
func (s *Store) Acquire(visitorID, targetName string) (jar http.CookieJar, release func()) {
	if visitorID == "" {
		return newJar(), func() {}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	s.dropExpired()
	k := key{visitorID, targetName}
	e, ok := s.jars[k]
	if !ok {
		s.makeRoom()
		e = &entry{jar: newJar()}
		s.jars[k] = e
	}
	e.refs++

	var once sync.Once
	return e.jar, func() {
		once.Do(func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			e.refs--
			e.idleSince = s.cfg.Now()
		})
	}
}

func (s *Store) dropExpired() {
	now := s.cfg.Now()
	for k, e := range s.jars {
		if e.refs == 0 && now.Sub(e.idleSince) > s.cfg.IdleTTL {
			delete(s.jars, k)
		}
	}
}

// makeRoom evicts the jar that has been idle the longest once the store is
// full. When every jar is in use nothing is evicted: signing a connected
// visitor out would be worse, and --max-sessions bounds how many there are.
func (s *Store) makeRoom() {
	if len(s.jars) < s.cfg.MaxJars {
		return
	}
	var oldest key
	var found bool
	for k, e := range s.jars {
		if e.refs == 0 && (!found || e.idleSince.Before(s.jars[oldest].idleSince)) {
			oldest, found = k, true
		}
	}
	if found {
		delete(s.jars, oldest)
	}
}

// targetJar adapts the standard jar to a single local target.
type targetJar struct{ jar *cookiejar.Jar }

func newJar() http.CookieJar {
	// New only fails for a bad PublicSuffixList, and there is none: a jar
	// holds one site's cookies, so there is no other site to protect.
	jar, _ := cookiejar.New(nil)
	return &targetJar{jar: jar}
}

// SetCookies stores the cookies for the target alone.
//
// Domain is dropped: an app configured with its production domain would
// otherwise have every cookie refused on localhost.
func (j *targetJar) SetCookies(u *url.URL, cookies []*http.Cookie) {
	own := make([]*http.Cookie, len(cookies))
	for i, c := range cookies {
		cp := *c //nolint:gosec // the site's own cookie, kept as it was set
		cp.Domain = ""
		own[i] = &cp
	}
	j.jar.SetCookies(asHTTPS(u), own)
}

// Cookies returns what the target should receive.
func (j *targetJar) Cookies(u *url.URL) []*http.Cookie {
	return j.jar.Cookies(asHTTPS(u))
}

// asHTTPS makes Secure cookies work: the target is usually plain http on
// localhost, but the visitor reached it over an encrypted tunnel.
func asHTTPS(u *url.URL) *url.URL {
	cp := *u
	cp.Scheme = "https"
	return &cp
}
