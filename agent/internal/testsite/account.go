package testsite

import (
	"crypto/rand"
	"crypto/subtle"
	"html/template"
	"net/http"
	"sync"

	"github.com/coder/websocket"
)

// The account pages: an ordinary app with a sign-in, the way a framework
// would do it. A check of Origin, a form token tied to a cookie, a Secure session cookie, a
// redirect after the POST, and a WebSocket that knows who opened it.

const (
	csrfCookie    = "csrf"
	sessionCookie = "session"
	loginPath     = "/account/login"
	mePath        = "/account/me"
)

// accounts holds the sessions in memory: restarting the site signs
// everybody out.
type accounts struct {
	mu    sync.Mutex
	names map[string]string // session id -> name
}

func registerAccount(mux *http.ServeMux) {
	a := &accounts{names: map[string]string{}}
	mux.HandleFunc("GET "+loginPath, a.loginPage)
	mux.HandleFunc("POST "+loginPath, a.login)
	mux.HandleFunc("GET "+mePath, a.me)
	mux.HandleFunc("POST /account/logout", a.logout)
	mux.HandleFunc("GET /account/ws", a.socket)
}

var loginTemplate = template.Must(template.New("login").Parse(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Sign in</title></head>
  <body>
    <form method="post" action="/account/login">
      <input type="hidden" name="token" value="{{.}}" />
      <label>Name <input name="name" /></label>
      <button id="sign-in">Sign in</button>
    </form>
  </body>
</html>
`))

var meTemplate = template.Must(template.New("me").Parse(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Your account</title></head>
  <body>
    <p id="who">{{.}}</p>
    <form method="post" action="/account/logout"><button id="sign-out">Sign out</button></form>
  </body>
</html>
`))

func (a *accounts) loginPage(w http.ResponseWriter, _ *http.Request) {
	token := rand.Text()
	// Two cookies in one response: joining them into one header would lose
	// the second.
	http.SetCookie(w, &http.Cookie{Name: csrfCookie, Value: token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode}) //nolint:gosec // no Secure: the test site is plain http
	http.SetCookie(w, &http.Cookie{Name: "theme", Value: "dark", Path: "/"})                                                      //nolint:gosec // a script may read it, on purpose
	render(w, loginTemplate, token)
}

func (a *accounts) login(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != "http://"+r.Host {
		http.Error(w, "the form came from another origin", http.StatusForbidden)
		return
	}
	c, err := r.Cookie(csrfCookie)
	if err != nil || c.Value == "" ||
		subtle.ConstantTimeCompare([]byte(c.Value), []byte(r.PostFormValue("token"))) != 1 {
		http.Error(w, "the form token does not match", http.StatusBadRequest)
		return
	}

	id := rand.Text()
	a.mu.Lock()
	a.names[id] = r.PostFormValue("name")
	a.mu.Unlock()

	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: id, Path: "/",
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
	http.Redirect(w, r, mePath, http.StatusSeeOther)
}

func (a *accounts) me(w http.ResponseWriter, r *http.Request) {
	name, ok := a.who(r)
	if !ok {
		http.Redirect(w, r, loginPath, http.StatusSeeOther)
		return
	}
	render(w, meTemplate, name)
}

// logout has no form token on purpose: it is what the cross-site test
// aims at.
func (a *accounts) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(sessionCookie); err == nil {
		a.mu.Lock()
		delete(a.names, c.Value)
		a.mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Path: "/", MaxAge: -1,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
	http.Redirect(w, r, loginPath, http.StatusSeeOther)
}

func (a *accounts) socket(w http.ResponseWriter, r *http.Request) {
	name, ok := a.who(r)
	if !ok {
		http.Error(w, "sign in first", http.StatusUnauthorized)
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = c.CloseNow() }()
	if err := c.Write(r.Context(), websocket.MessageText, []byte(name)); err != nil {
		return
	}
	// Stay open until the client leaves.
	_, _, _ = c.Read(r.Context())
}

func (a *accounts) who(r *http.Request) (string, bool) {
	c, err := r.Cookie(sessionCookie)
	if err != nil {
		return "", false
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	name, ok := a.names[c.Value]
	return name, ok
}

func render(w http.ResponseWriter, t *template.Template, data string) {
	w.Header().Set("content-type", "text/html; charset=utf-8")
	w.Header().Set("cache-control", "no-store")
	_ = t.Execute(w, data)
}
