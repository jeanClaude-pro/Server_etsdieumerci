const mongoose = require("mongoose");

// One document. Each number grows when records of that area change, whichever
// server process made the change. Open pages compare it and reload themselves
// (middleware/liveChanges.js, routes/live.js). It says nothing about the data.
const liveCounterSchema = new mongoose.Schema({
  _id: { type: String, default: "live" },
  sales: { type: Number, default: 0 },
  entries: { type: Number, default: 0 },
  expenses: { type: Number, default: 0 },
  closings: { type: Number, default: 0 },
  transfers: { type: Number, default: 0 },
}, { versionKey: false, collection: "live_counter" });

module.exports = mongoose.models.LiveCounter || mongoose.model("LiveCounter", liveCounterSchema);
