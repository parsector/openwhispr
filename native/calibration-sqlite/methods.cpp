NODE_METHOD(Database::JS_calibrationGuard) {
  Database* db = Unwrap<Database>(info.This());
  REQUIRE_DATABASE_OPEN(db);
  UseIsolate;
  if (!info[0]->IsSharedArrayBuffer() || !info[1]->IsBigInt() || !info[2]->IsString()) {
    ThrowTypeError("Expected shared cancellation flag, monotonic deadline and WAL path");
    return;
  }
  auto backing = info[0].As<v8::SharedArrayBuffer>()->GetBackingStore();
  bool lossless = false;
  const uint64_t deadline = info[1].As<v8::BigInt>()->Uint64Value(&lossless);
  if (backing->ByteLength() != sizeof(int32_t) || !lossless || !deadline || db->calibration_guard) {
    ThrowTypeError("Invalid or already installed calibration guard");
    return;
  }
  v8::String::Utf8Value wal_path(isolate, info[2]);
  db->calibration_guard.reset(new CalibrationReadGuard(backing, deadline, *wal_path));
  sqlite3_progress_handler(db->db_handle, 1000, CalibrationReadGuard::Progress, db->calibration_guard.get());
}

NODE_METHOD(Database::JS_calibrationPin) {
  Database* db = Unwrap<Database>(info.This());
  REQUIRE_DATABASE_OPEN(db);
  if (!db->calibration_guard) { ThrowTypeError("Calibration guard is not installed"); return; }
  info.GetReturnValue().Set(db->calibration_guard->Pin());
}

NODE_METHOD(Database::JS_calibrationCheck) {
  Database* db = Unwrap<Database>(info.This());
  REQUIRE_DATABASE_OPEN(db);
  UseIsolate;
  UseContext;
  if (!db->calibration_guard) { ThrowTypeError("Calibration guard is not installed"); return; }
  auto& guard = *db->calibration_guard;
  const int reason = guard.Check(true);
  if (!reason) {
    const uint64_t deadline = guard.pinned ? std::min(guard.overall_deadline, guard.pin_deadline) : guard.overall_deadline;
    const uint64_t now = uv_hrtime();
    int wait_ms = deadline > now ? static_cast<int>(std::min(100ull, (deadline - now) / 1000000ull)) : 0;
    if (info[0]->IsInt32()) wait_ms = std::min(wait_ms, std::max(0, info[0].As<v8::Int32>()->Value()));
    // Configure the busy handler without issuing a PRAGMA while an inventory
    // iterator is active. This method runs only between SQLite operations.
    sqlite3_busy_timeout(db->db_handle, wait_ms);
  }
  auto result = v8::Object::New(isolate);
  const auto number = [&](const char* key, double value) {
    result->Set(ctx, StringFromUtf8(isolate, key, -1), v8::Number::New(isolate, value)).Check();
  };
  number("reason", reason);
  number("walBaselineBytes", guard.baseline);
  number("walPeakBytes", guard.peak);
  number("walObservedGrowthBytes", guard.peak - guard.baseline);
  number("filesystemBytesRead", guard.filesystem_bytes);
  number("abortMonotonicMs", guard.aborted_at / 1e6);
  number("pinDeadlineMonotonicMs", guard.pin_deadline / 1e6);
  info.GetReturnValue().Set(result);
}
