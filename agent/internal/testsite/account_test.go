package testsite_test

import (
	"context"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The account pages imitate an ordinary signed-in app. The e2e sign-in
// tests rest on them, so what they refuse matters as much as what they
// allow.

// browser is a client that keeps cookies and does not follow redirects.
//
// The session cookie is Secure and the test server is plain http, so the
// jar is asked about https (what internal/cookies does for real).
type browser struct {
	t    *testing.T
	base string
	jar  *cookiejar.Jar
	// origin is the Origin header to send; the site's own by default.
	origin string
}

func newBrowser(t *testing.T) *browser {
	t.Helper()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	base := newSite(t).URL
	return &browser{t: t, base: base, jar: jar, origin: base}
}

func (b *browser) secureURL() *url.URL {
	b.t.Helper()
	u, err := url.Parse(strings.Replace(b.base, "http://", "https://", 1) + "/")
	if err != nil {
		b.t.Fatal(err)
	}
	return u
}

func (b *browser) cookieHeader() string {
	var parts []string
	for _, c := range b.jar.Cookies(b.secureURL()) {
		parts = append(parts, c.Name+"="+c.Value)
	}
	return strings.Join(parts, "; ")
}

// answer is what the tests need of a response whose body has been read.
type answer struct {
	StatusCode int
	Header     http.Header
}

func (b *browser) do(method, path string, form url.Values) (answer, string) {
	b.t.Helper()
	req, err := http.NewRequestWithContext(b.t.Context(), method, b.base+path, strings.NewReader(form.Encode()))
	if err != nil {
		b.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Origin", b.origin)
	if c := b.cookieHeader(); c != "" {
		req.Header.Set("Cookie", c)
	}
	res, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		b.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		b.t.Fatal(err)
	}
	b.jar.SetCookies(b.secureURL(), res.Cookies())
	return answer{StatusCode: res.StatusCode, Header: res.Header}, string(body)
}

var tokenField = regexp.MustCompile(`name="token" value="([^"]+)"`)

func (b *browser) signIn(name string) answer {
	b.t.Helper()
	_, page := b.do(http.MethodGet, "/account/login", nil)
	m := tokenField.FindStringSubmatch(page)
	if m == nil {
		b.t.Fatalf("the form has no token: %s", page)
	}
	res, _ := b.do(http.MethodPost, "/account/login", url.Values{"name": {name}, "token": {m[1]}})
	return res
}

func (b *browser) wantRedirect(res answer, to string) {
	b.t.Helper()
	if res.StatusCode != http.StatusSeeOther || res.Header.Get("Location") != to {
		b.t.Errorf("a redirect to %s was expected, got: %d %q", to, res.StatusCode, res.Header.Get("Location"))
	}
}

func TestAccountLoginPageSetsTwoCookies(t *testing.T) {
	b := newBrowser(t)
	res, _ := b.do(http.MethodGet, "/account/login", nil)
	if got := len(res.Header.Values("Set-Cookie")); got != 2 {
		t.Errorf("2 Set-Cookie headers expected, got %d", got)
	}
}

func TestAccountLogin(t *testing.T) {
	b := newBrowser(t)
	res := b.signIn("ada")
	b.wantRedirect(res, "/account/me")
	set := res.Header.Get("Set-Cookie")
	for _, attr := range []string{"session=", "HttpOnly", "Secure", "SameSite=Strict"} {
		if !strings.Contains(set, attr) {
			t.Errorf("the session cookie lacks %s: %s", attr, set)
		}
	}
	if _, page := b.do(http.MethodGet, "/account/me", nil); !strings.Contains(page, `<p id="who">ada</p>`) {
		t.Errorf("the page does not name the user: %s", page)
	}
}

func TestAccountLoginRefusesAWrongToken(t *testing.T) {
	b := newBrowser(t)
	b.do(http.MethodGet, "/account/login", nil)
	for _, token := range []string{"", "guessed"} {
		res, _ := b.do(http.MethodPost, "/account/login", url.Values{"name": {"ada"}, "token": {token}})
		if res.StatusCode != http.StatusBadRequest {
			t.Errorf("token %q was answered %d, 400 expected", token, res.StatusCode)
		}
	}
}

// Without the cookie an empty token must not match an empty cookie.
func TestAccountLoginRefusesAMissingCookie(t *testing.T) {
	res, _ := newBrowser(t).do(http.MethodPost, "/account/login", url.Values{"name": {"ada"}})
	if res.StatusCode != http.StatusBadRequest {
		t.Errorf("400 expected, got %d", res.StatusCode)
	}
}

func TestAccountLoginRefusesAnotherOrigin(t *testing.T) {
	b := newBrowser(t)
	b.origin = "https://x.github.io"
	if res := b.signIn("ada"); res.StatusCode != http.StatusForbidden {
		t.Errorf("403 expected, got %d", res.StatusCode)
	}
}

func TestAccountMeNeedsASession(t *testing.T) {
	b := newBrowser(t)
	res, _ := b.do(http.MethodGet, "/account/me", nil)
	b.wantRedirect(res, "/account/login")
}

func TestAccountLogout(t *testing.T) {
	b := newBrowser(t)
	b.signIn("ada")
	res, _ := b.do(http.MethodPost, "/account/logout", nil)
	b.wantRedirect(res, "/account/login")
	if strings.Contains(b.cookieHeader(), "session=") {
		t.Error("the session cookie is still there")
	}
}

func TestAccountNameIsEscaped(t *testing.T) {
	b := newBrowser(t)
	b.signIn("<script>x</script>")
	if _, page := b.do(http.MethodGet, "/account/me", nil); strings.Contains(page, "<script>x") {
		t.Error("the name was written into the page as HTML")
	}
}

func TestAccountSocket(t *testing.T) {
	b := newBrowser(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	_, res, err := websocket.Dial(ctx, b.base+"/account/ws", nil) //nolint:bodyclose // Dial closes it, or hands it to the connection
	if err == nil || res == nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("401 expected without a session, got: %v %v", res, err)
	}

	b.signIn("ada")
	conn, _, err := websocket.Dial(ctx, b.base+"/account/ws", //nolint:bodyclose // Dial closes it, or hands it to the connection
		&websocket.DialOptions{HTTPHeader: http.Header{"Cookie": {b.cookieHeader()}}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.CloseNow() }()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "ada" {
		t.Errorf("the socket said %q", data)
	}
}
