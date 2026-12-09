package main

import (
	"bufio"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/coder/websocket"
)

// Reads a recording back the way the panel's player does.
func readRecording(t *testing.T, path string) (recordHeader, []struct {
	dir  byte
	typ  byte
	data string
}) {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	r := bufio.NewReader(gz)
	magic := make([]byte, len(recordMagic))
	if _, err := io.ReadFull(r, magic); err != nil || string(magic) != recordMagic {
		t.Fatalf("magic %q %v", magic, err)
	}
	line, _ := r.ReadString('\n')
	var h recordHeader
	if err := json.Unmarshal([]byte(line), &h); err != nil {
		t.Fatal(err)
	}
	var out []struct {
		dir  byte
		typ  byte
		data string
	}
	for {
		var head [10]byte
		if _, err := io.ReadFull(r, head[:]); err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
		b := make([]byte, binary.BigEndian.Uint32(head[6:10]))
		if _, err := io.ReadFull(r, b); err != nil {
			t.Fatal(err)
		}
		out = append(out, struct {
			dir  byte
			typ  byte
			data string
		}{head[0], head[5], string(b)})
	}
	return h, out
}

func TestRecorderWritesBothDirectionsWhenInputIsRecorded(t *testing.T) {
	dir := t.TempDir()
	s := &Session{VM: "vm-1", VMName: "web", UserID: "u", ConnectionID: "c"}
	spec := &RecordSpec{ID: "0b8e5c1a-7d2f-4e61-8a3b-5c6d7e8f9a0b", Input: true}
	r, err := openRecorder(dir, spec, s, "binary", 0)
	if err != nil {
		t.Fatal(err)
	}
	r.frame(true, websocket.MessageBinary, []byte("RFB 003.008\n"))
	r.frame(false, websocket.MessageBinary, []byte("key"))
	size, problem := r.close()
	if size == 0 || problem != "" {
		t.Fatalf("size %d problem %q", size, problem)
	}
	h, frames := readRecording(t, filepath.Join(dir, spec.ID+".lvmrec.gz"))
	if h.VMName != "web" || !h.Input || h.Subprotocol != "binary" {
		t.Fatalf("header %+v", h)
	}
	if len(frames) != 2 || frames[0].dir != 'S' || frames[0].data != "RFB 003.008\n" || frames[1].dir != 'C' || frames[1].data != "key" || frames[1].typ != byte(websocket.MessageBinary) {
		t.Fatalf("frames %+v", frames)
	}
}

func TestRecorderKeepsOnlyTheScreenWithoutInputAndStopsAtItsLimit(t *testing.T) {
	dir := t.TempDir()
	spec := &RecordSpec{ID: "1b8e5c1a-7d2f-4e61-8a3b-5c6d7e8f9a0b"}
	r, err := openRecorder(dir, spec, &Session{}, "", 30)
	if err != nil {
		t.Fatal(err)
	}
	r.frame(false, websocket.MessageBinary, []byte("typed password"))
	r.frame(true, websocket.MessageBinary, []byte("screen"))
	r.frame(true, websocket.MessageBinary, []byte(strings.Repeat("x", 40)))
	if _, problem := r.close(); problem != "RECORDING_LIMIT" {
		t.Fatalf("problem %q", problem)
	}
	_, frames := readRecording(t, filepath.Join(dir, spec.ID+".lvmrec.gz"))
	if len(frames) != 1 || frames[0].data != "screen" {
		t.Fatalf("frames %+v", frames)
	}
}

func TestRecorderRefusesAnIdThatIsNotOne(t *testing.T) {
	if _, err := openRecorder(t.TempDir(), &RecordSpec{ID: "../../etc/passwd"}, &Session{}, "", 0); err == nil {
		t.Fatal("a path was accepted as a recording id")
	}
	var nilRec *recorder
	nilRec.frame(true, websocket.MessageBinary, []byte("x")) // no recording: nothing happens
}
