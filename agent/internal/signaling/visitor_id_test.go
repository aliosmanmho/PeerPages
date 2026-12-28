package signaling

import (
	"strings"
	"testing"
)

// The visitor id is a credential: an error about a malformed one ends up in
// the agent's log, so it must not repeat the value.
func TestVisitorIDErrorHidesTheValue(t *testing.T) {
	const almost = "0123456789ABCDEF0123456789ABCDEF"
	for name, raw := range map[string]string{
		"a malformed string": `"` + almost + `"`,
		"the wrong type":     `["` + almost + `"]`,
	} {
		_, err := Parse(`{"v":1,"t":"offer","sid":"0123456789abcdef","sdp":"v=0","vid":` + raw + `}`)
		if err == nil {
			t.Fatalf("%s: should have been refused", name)
		}
		if strings.Contains(err.Error(), almost) {
			t.Errorf("%s: the error repeats the visitor id: %v", name, err)
		}
	}
}
