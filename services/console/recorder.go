package main

import (
	"bufio"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// A recorded console session (the API asks for it in the session, from the logging settings): the frames the VM sent
// and, with Input, the frames the browser sent (keyboard and mouse), each with the milliseconds since the start, in
// one gzip file the panel plays back. The file:
//
//	"LVMREC1\n", a JSON header line, then records: direction byte ('S' from the VM, 'C' from the browser),
//	uint32 milliseconds, frame type byte (1 text, 2 binary), uint32 length, the bytes (big-endian numbers).
//
// A recording that grows past its limit stops (the session goes on) and says so in its "closed" event.
type RecordSpec struct {
	ID    string `json:"id"`
	Input bool   `json:"input"`
}

const recordMagic = "LVMREC1\n"

var recordID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type recorder struct {
	mu      sync.Mutex
	f       *os.File
	buf     *bufio.Writer
	gz      *gzip.Writer
	start   time.Time
	input   bool
	max     int64
	written int64 // uncompressed bytes of records
	frames  int64
	full    bool
	err     error
}

type recordHeader struct {
	V           int    `json:"v"`
	ID          string `json:"id"`
	VM          string `json:"vm"`
	VMName      string `json:"vmName"`
	UserID      string `json:"userId"`
	Connection  string `json:"connectionId"`
	StartedAt   string `json:"startedAt"`
	Input       bool   `json:"input"`
	Subprotocol string `json:"subprotocol"`
}

func openRecorder(dir string, spec *RecordSpec, s *Session, subprotocol string, maxBytes int64) (*recorder, error) {
	if dir == "" || spec == nil || !recordID.MatchString(spec.ID) {
		return nil, errors.New("invalid recording")
	}
	f, err := os.OpenFile(filepath.Join(dir, spec.ID+".lvmrec.gz"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return nil, err
	}
	buf := bufio.NewWriterSize(f, 64<<10)
	gz, _ := gzip.NewWriterLevel(buf, gzip.BestSpeed)
	r := &recorder{f: f, buf: buf, gz: gz, start: time.Now(), input: spec.Input, max: maxBytes}
	head, _ := json.Marshal(recordHeader{V: 1, ID: spec.ID, VM: s.VM, VMName: s.VMName, UserID: s.UserID, Connection: s.ConnectionID,
		StartedAt: r.start.UTC().Format(time.RFC3339Nano), Input: spec.Input, Subprotocol: subprotocol})
	if _, err := gz.Write(append([]byte(recordMagic), append(head, '\n')...)); err != nil {
		f.Close()
		return nil, err
	}
	return r, nil
}

// frame records one WebSocket message; fromVM false is the browser's (kept only when the input is recorded).
func (r *recorder) frame(fromVM bool, typ websocket.MessageType, data []byte) {
	if r == nil || (!fromVM && !r.input) {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.full || r.err != nil {
		return
	}
	if r.max > 0 && r.written+int64(len(data))+10 > r.max {
		r.full = true
		return
	}
	var h [10]byte
	h[0] = 'C'
	if fromVM {
		h[0] = 'S'
	}
	binary.BigEndian.PutUint32(h[1:5], uint32(time.Since(r.start).Milliseconds()))
	h[5] = byte(typ)
	binary.BigEndian.PutUint32(h[6:10], uint32(len(data)))
	if _, err := r.gz.Write(h[:]); err != nil {
		r.err = err
		return
	}
	if _, err := r.gz.Write(data); err != nil {
		r.err = err
		return
	}
	r.written += int64(len(data)) + 10
	r.frames++
}

// close finishes the file and says how it went: its size on disk and why it stopped early, if it did.
func (r *recorder) close() (size int64, problem string) {
	if r == nil {
		return 0, ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.gz.Close(); err != nil && r.err == nil {
		r.err = err
	}
	if err := r.buf.Flush(); err != nil && r.err == nil {
		r.err = err
	}
	_ = r.f.Sync()
	if info, err := r.f.Stat(); err == nil {
		size = info.Size()
	}
	_ = r.f.Close()
	switch {
	case r.err != nil:
		problem = "RECORDING_WRITE_FAILED"
	case r.full:
		problem = "RECORDING_LIMIT"
	}
	return size, problem
}
