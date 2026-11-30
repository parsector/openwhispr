// The packaged app uses one SQLite library; only worker readers install this
// guard. No JS callback, SQL, or unowned sqlite3* crosses the progress hook.
#include <atomic>
#include <memory>
#include <uv.h>
#include <fcntl.h>

struct CalibrationReadGuard {
  enum Reason { NONE = 0, CANCELLED = 1, TIMEOUT = 2, PRESSURE = 3, INVALIDATED = 4 };
  std::shared_ptr<v8::BackingStore> backing;
  int32_t* reason;
  uint64_t overall_deadline;
  uint64_t pin_deadline = 0;
  uint64_t aborted_at = 0;
  uint64_t next_sample = 0;
  uint64_t baseline = 0;
  uint64_t peak = 0;
  uint64_t previous_size = 0;
  uint64_t device = 0;
  uint64_t inode = 0;
  uint64_t filesystem_bytes = 0;
  int latched_reason = NONE;
  std::string wal_path;
  bool pinned = false;
  bool seen_file = false;
  bool seen_header = false;
  unsigned char header[24] = {};

  CalibrationReadGuard(std::shared_ptr<v8::BackingStore> bytes, uint64_t deadline,
                       const std::string& path)
      : backing(bytes), reason(static_cast<int32_t*>(bytes->Data())),
        overall_deadline(deadline), wal_path(path) {}

  int Abort(int value) {
    if (latched_reason) return latched_reason;
    std::atomic_ref<int32_t> flag(*reason);
    int32_t expected = NONE;
    flag.compare_exchange_strong(expected, value, std::memory_order_seq_cst);
    if (!aborted_at) aborted_at = uv_hrtime();
    latched_reason = flag.load(std::memory_order_seq_cst);
    return latched_reason;
  }

  int Sample() {
    uv_fs_t request;
    int status = uv_fs_stat(nullptr, &request, wal_path.c_str(), nullptr);
    uv_stat_t stat = {};
    if (status == 0) stat = request.statbuf;
    uv_fs_req_cleanup(&request);
    if (status < 0) {
      if (status == UV_ENOENT && !seen_file) return NONE;
      return Abort(INVALIDATED);
    }
    const uint64_t size = stat.st_size;
    if (seen_file && (stat.st_dev != device || stat.st_ino != inode || size < previous_size))
      return Abort(INVALIDATED);
    device = stat.st_dev;
    inode = stat.st_ino;
    previous_size = size;
    seen_file = true;
    peak = std::max(peak, size);
    if (size > 128ull * 1024 * 1024 || (size > baseline && size - baseline >= 64ull * 1024 * 1024))
      return Abort(PRESSURE);

    if (size >= 32) {
      const int descriptor = uv_fs_open(nullptr, &request, wal_path.c_str(), O_RDONLY, 0, nullptr);
      uv_fs_req_cleanup(&request);
      if (descriptor < 0) return Abort(INVALIDATED);
      unsigned char current[24];
      uv_buf_t buffer = uv_buf_init(reinterpret_cast<char*>(current), sizeof(current));
      status = uv_fs_read(nullptr, &request, descriptor, &buffer, 1, 0, nullptr);
      uv_fs_req_cleanup(&request);
      const int close_status = uv_fs_close(nullptr, &request, descriptor, nullptr);
      uv_fs_req_cleanup(&request);
      if (status != static_cast<int>(sizeof(current)) || close_status < 0) return Abort(INVALIDATED);
      filesystem_bytes += sizeof(current);
      if (seen_header && memcmp(header, current, sizeof(header))) return Abort(INVALIDATED);
      memcpy(header, current, sizeof(header));
      seen_header = true;
    }
    return NONE;
  }

  int Check(bool force_sample = false) {
    if (latched_reason) return latched_reason;
    const uint64_t now = uv_hrtime();
    const int value = std::atomic_ref<int32_t>(*reason).load(std::memory_order_seq_cst);
    if (value) {
      return Abort(value);
    }
    if (now >= overall_deadline || (pinned && now >= pin_deadline)) return Abort(TIMEOUT);
    if (pinned && (force_sample || now >= next_sample)) {
      next_sample = now + 50ull * 1000 * 1000;
      return Sample();
    }
    return NONE;
  }

  int Pin() {
    if (pinned) return Abort(INVALIDATED);
    if (Check()) return Check();
    // Baseline is admission pressure, not growth attributed to this reader.
    uv_fs_t request;
    const int status = uv_fs_stat(nullptr, &request, wal_path.c_str(), nullptr);
    if (status == 0) baseline = request.statbuf.st_size;
    uv_fs_req_cleanup(&request);
    if (status < 0 && status != UV_ENOENT) return Abort(INVALIDATED);
    peak = baseline;
    pin_deadline = uv_hrtime() + 5000ull * 1000 * 1000;
    pinned = true;
    return Check(true);
  }

  static int Progress(void* state) {
    return static_cast<CalibrationReadGuard*>(state)->Check() != NONE;
  }
};
