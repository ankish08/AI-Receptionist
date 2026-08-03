const express = require("express");
const axios = require("axios");
const FormData = require("form-data");
require("dotenv").config();

const app = express();
app.use(express.json());

let activePort = Number(process.env.PORT || 3000);

const TELNYX_API_BASE = process.env.TELNYX_API_BASE || "https://api.telnyx.com/v2";
const TELNYX_API_KEY = process.env.TELNYX_API_KEY || "";
const DEFAULT_SALON_ID = process.env.DEFAULT_SALON_ID || "95";
const DEFAULT_SALON_NAME = process.env.DEFAULT_SALON_NAME || "Test Account";
const TELNYX_VOICE = process.env.TELNYX_VOICE || "female";

const sessions = new Map();
const tokenCache = {}; // keyed by vendorId (or 'default')
const salonMetaCache = {}; // keyed by vendorId

function createSession(sessionId) {
    return {
        id: sessionId,
        step: "greeting",
    greeted: false,
        customer: null,
        history: []
    };
}

function getSession(sessionId) {
    if (!sessions.has(sessionId)) {
        sessions.set(sessionId, createSession(sessionId));
    }
    return sessions.get(sessionId);
}

function normalize(text) {
    return (text || "").toLowerCase().trim();
}

function isLikelyJwt(token) {
    return typeof token === "string" && token.split(".").length === 3;
}

function readBrokerToken(payload = {}) {
    return (
        payload.token ||
        payload.access_token ||
        payload.data?.token ||
        payload.data?.access_token ||
        null
    );
}

function extractSalon(text) {
    const match = text.match(/salon\s*(?:id|#)?\s*(\d+)/i);
    if (match) return { id: match[1] };
    if (text.includes("downtown")) return { name: "Downtown Salon" };
    if (text.includes("crystal")) return { name: "Crystal Salon" };
    return null;
}

function extractStaffPreference(text) {
    const idMatch = String(text || "").match(/staff\s*#?\s*(\d+)/i);
    if (idMatch) {
        return { staffId: idMatch[1], raw: idMatch[0], label: `staff ${idMatch[1]}` };
    }
    return null;
}

function isRescheduleOrCancelIntent(text = "") {
    const normalized = normalize(text);
    return (
        /\bcancel|cancellation|cancelled|call off\b/i.test(normalized) ||
        /\breschedule|re\s*schedule|change\s+(my\s+)?appointment|move\s+(my\s+)?appointment\b/i.test(normalized)
    );
}

function buildDirectCallReply(action = "manage", salon = {}) {
    const salonName = salon?.name || "the salon";
    const salonPhone = salon?.phone ? ` at ${salon.phone}` : "";
    const actionLabel = action === "reschedule" ? "reschedule" : action === "cancel" ? "cancel" : "make changes to";
    return `For ${actionLabel} requests, please call ${salonName} directly${salonPhone}. I can help you create a new booking right now.`;
}

function extractService(text) {
    const serviceMap = [
        { key: "haircut", name: "Haircut" },
        { key: "massage", name: "Massage" },
        { key: "facial", name: "Facial" },
        { key: "nails", name: "Nails" }
    ];

    const found = serviceMap.find((item) => text.includes(item.key));
    return found ? { name: found.name } : null;
}

function tokenizeServiceWords(text = "") {
    const stopWords = new Set(["i", "want", "to", "book", "an", "appointment", "with", "for", "at", "on", "the", "a", "and", "service", "please", "today", "tomorrow", "staff"]);
    return String(text || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .map((w) => w.trim())
        .filter((w) => w.length >= 3 && !stopWords.has(w));
}

function serviceDisplayPrice(service = {}) {
    const value = resolveServiceAmount(service);
    const num = Number(value);
    return Number.isFinite(num) ? num.toFixed(2) : String(value || "0.00");
}

function resolveServiceAmount(service = {}) {
    const sale = Number(service?.sale_price);
    const base = Number(service?.price);

    // Treat zero/invalid sale_price as "no sale" and fall back to base price.
    if (Number.isFinite(sale) && sale > 0) {
        return sale;
    }
    if (Number.isFinite(base) && base >= 0) {
        return base;
    }
    return 0;
}

function findServiceCandidates(services, userText = "") {
    const words = tokenizeServiceWords(userText);
    if (!words.length) return [];

    const scored = services
        .map((item) => {
            const haystack = `${normalize(item?.service)} ${normalize(item?.category)}`;
            const score = words.reduce((acc, w) => acc + (haystack.includes(w) ? 1 : 0), 0);
            return { item, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.item);

    return scored;
}

function dedupeServicesById(services = []) {
    const seen = new Set();
    const out = [];
    for (const svc of Array.isArray(services) ? services : []) {
        const key = String(svc?.id || "").trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(svc);
    }
    return out;
}

function parseRequestedServices(services = [], userText = "") {
    const normalizedInput = normalize(userText);
    const explicit = dedupeServicesById(
        (Array.isArray(services) ? services : []).filter((svc) => {
            const name = normalize(svc?.service || "");
            return Boolean(name) && normalizedInput.includes(name);
        })
    );
    if (explicit.length) return explicit;

    const fuzzy = findServiceCandidates(services, userText);
    if (!fuzzy.length) return [];
    return [fuzzy[0]];
}

function serviceTotalAmount(services = []) {
    return (Array.isArray(services) ? services : []).reduce((sum, svc) => sum + Number(resolveServiceAmount(svc) || 0), 0);
}

function serviceTotalDuration(services = []) {
    return (Array.isArray(services) ? services : []).reduce((sum, svc) => sum + Number(svc?.duration || 30), 0);
}

function serviceNamesLabel(services = []) {
    return (Array.isArray(services) ? services : [])
        .map((s) => s?.service)
        .filter(Boolean)
        .join(", ");
}

function extractDate(text) {
    const normalized = normalize(text);
    if (normalized.includes("today")) {
        const now = new Date();
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    }
    if (normalized.includes("tomorrow")) {
        const d = new Date();
        d.setDate(d.getDate() + 1);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
    const match = text.match(/(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})/);
    return match ? match[1] : null;
}

function formatBookingDate(inputDate) {
    if (!inputDate) return null;

    const normalized = inputDate.replace(/\//g, "-");
    const parts = normalized.split("-");
    if (parts.length !== 3) return null;

    if (parts[0].length === 4) {
        const [year, month, day] = parts;
        return `${day.padStart(2, "0")}-${month.padStart(2, "0")}-${year}`;
    }

    let [day, month, year] = parts;
    if (year.length === 2) {
        year = `20${year}`;
    }
    return `${day.padStart(2, "0")}-${month.padStart(2, "0")}-${year}`;
}

function addMinutesToTime(startTime, minutesToAdd = 30) {
    const match = (startTime || "").match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return "10:30";

    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const total = hour * 60 + minute + minutesToAdd;
    const nextHour = Math.floor((total % (24 * 60)) / 60);
    const nextMinute = total % 60;

    return `${String(nextHour).padStart(2, "0")}:${String(nextMinute).padStart(2, "0")}`;
}

function buildServiceTimeSummary(services = [], startTime = "10:00") {
    const items = [];
    let cursor = String(startTime || "10:00");

    for (const svc of Array.isArray(services) ? services : []) {
        const duration = Number(svc?.duration || 30);
        const end = addMinutesToTime(cursor, duration);
        const label = String(svc?.service || "Service").trim();
        items.push(`${label} (${cursor}-${end})`);
        cursor = end;
    }

    return items;
}

function extractTime(text) {
    const twelveHour = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
    if (twelveHour) {
        let hour = Number(twelveHour[1]);
        const minute = String(twelveHour[2] || "00").padStart(2, "0");
        const meridiem = twelveHour[3].toLowerCase();
        if (meridiem === "pm" && hour < 12) hour += 12;
        if (meridiem === "am" && hour === 12) hour = 0;
        return `${String(hour).padStart(2, "0")}:${minute}`;
    }
    const match = text.match(/(\d{1,2}:\d{2})/);
    return match ? match[1] : null;
}

function buildDateTimePrompt(session = {}) {
    if (session.date && !session.time) {
        return `Great, I noted the date as ${session.date}. What time would you like?`;
    }
    if (!session.date && session.time) {
        return `Great, I noted the time as ${session.time}. What date would you like?`;
    }
    return "What date and time would you like?";
}

function extractCustomer(text) {
    const raw = String(text || "").trim();
    const phoneMatch = raw.match(/(\+?\d[\d\s()-]{6,}\d)/);
    const phone = phoneMatch ? phoneMatch[1].trim() : null;

    // Remove phone and common filler phrases so compact inputs like
    // "neha 087777777" and verbose forms both map to a clean name.
    let remaining = raw;
    if (phone) {
        remaining = remaining.replace(phone, " ");
    }

    remaining = remaining
        .replace(/\b(and\s+)?my\s+phone\s+is\b/gi, " ")
        .replace(/\b(phone|mobile|number)\s*(is|:)\b/gi, " ")
        .replace(/\bmy\s+name\s+is\b/gi, " ")
        .replace(/\bname\s*(is|:|'s)\b/gi, " ")
        .replace(/\bi\s*(am|m)\b/gi, " ")
        .replace(/\bthis\s+is\b/gi, " ")
        .replace(/\bcall\s*me\b/gi, " ")
        .replace(/[^a-zA-Z\s'-]/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    const nameMatch = remaining.match(/^([A-Za-z][A-Za-z'\-]*(?:\s+[A-Za-z][A-Za-z'\-]*){0,3})$/);
    const name = nameMatch ? nameMatch[1].trim() : null;

    return { name, phone };
}

function extractDialCodeFromPhone(phone = "") {
    const match = String(phone || "").trim().match(/^\+(\d{1,4})/);
    return match ? `+${match[1]}` : null;
}

function inferDialCodeFromCountry(country = "") {
    const normalized = normalize(country);
    const map = {
        india: "+91",
        ireland: "+353",
        uk: "+44",
        "united kingdom": "+44",
        "united states": "+1",
        usa: "+1",
        canada: "+1",
        australia: "+61",
        germany: "+49",
        france: "+33",
        spain: "+34",
        italy: "+39"
    };
    return map[normalized] || null;
}

function applyDialCodeToPhone(rawPhone = "", dialCode = "") {
    if (!rawPhone) return null;

    const trimmed = String(rawPhone).trim();
    if (trimmed.startsWith("+")) {
        const normalizedDigits = trimmed.replace(/[^\d+]/g, "");
        return normalizedDigits;
    }

    const localDigits = normalizePhone(trimmed);
    if (!localDigits) return null;
    if (!dialCode) return localDigits;
    return `${dialCode}${localDigits}`;
}

function toMinutes(value = "") {
    const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    return Number(match[1]) * 60 + Number(match[2]);
}

function parseBookedTimeRange(rawValue = "") {
    const text = String(rawValue || "").trim();
    const range = text.match(/(\d{1,2}:\d{2})\s*to\s*(\d{1,2}:\d{2})/i);
    if (range) {
        return { start: range[1], end: range[2] };
    }

    try {
        const parsed = JSON.parse(text);
        if (parsed?.startTime && parsed?.endTime) {
            return { start: parsed.startTime, end: parsed.endTime };
        }
    } catch (error) {
        // ignore parse errors and fall through
    }

    return { start: "", end: "" };
}

function hasTimeOverlap(startA, endA, startB, endB) {
    const a1 = toMinutes(startA);
    const a2 = toMinutes(endA);
    const b1 = toMinutes(startB);
    const b2 = toMinutes(endB);
    if ([a1, a2, b1, b2].some((x) => x === null)) return false;
    return a1 < b2 && b1 < a2;
}

function toHHMM(totalMinutes) {
    const safe = ((Number(totalMinutes) % (24 * 60)) + (24 * 60)) % (24 * 60);
    const h = Math.floor(safe / 60);
    const m = safe % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function bookingDayName(bookingDate) {
    const parts = String(bookingDate || "").split("-");
    if (parts.length !== 3) return null;
    const [day, month, year] = parts.map((x) => Number(x));
    if (!day || !month || !year) return null;
    const date = new Date(year, month - 1, day);
    return date.toLocaleDateString("en-US", { weekday: "long" });
}

function parseWorkingWindow(workingHoursRaw, bookingDate) {
    const fallback = { from: "09:00", to: "21:00" };
    try {
        const all = JSON.parse(String(workingHoursRaw || "[]"));
        if (!Array.isArray(all) || !all.length) return fallback;
        const wantedDay = normalize(bookingDayName(bookingDate) || "");
        const dayRow = all.find((r) => normalize(r?.day) === wantedDay) || all[0];
        if (!dayRow?.from || !dayRow?.to) return fallback;
        return { from: dayRow.from, to: dayRow.to };
    } catch (error) {
        return fallback;
    }
}

function suggestStartTimes(bookedRows, requestedStart, durationMinutes, workingWindow, limit = 3) {
    const occupied = (Array.isArray(bookedRows) ? bookedRows : [])
        .map((row) => parseBookedTimeRange(row?.booking_time || ""))
        .filter((r) => r.start && r.end)
        .map((r) => ({ from: toMinutes(r.start), to: toMinutes(r.end) }))
        .filter((r) => r.from !== null && r.to !== null);

    const slotSize = Number(durationMinutes || 30);
    const startMin = toMinutes(requestedStart) ?? 9 * 60;
    const dayStart = toMinutes(workingWindow?.from || "09:00") ?? 9 * 60;
    const dayEnd = toMinutes(workingWindow?.to || "21:00") ?? 21 * 60;

    const begin = Math.max(startMin, dayStart);
    const suggestions = [];

    for (let t = begin; t + slotSize <= dayEnd; t += 15) {
        const end = t + slotSize;
        const overlap = occupied.some((o) => t < o.to && o.from < end);
        if (!overlap) {
            suggestions.push(toHHMM(t));
            if (suggestions.length >= limit) break;
        }
    }

    return suggestions;
}

function normalizePhone(phone) {
    return String(phone || "").replace(/\D/g, "");
}

function splitName(fullName = "") {
    const cleaned = String(fullName || "").trim();
    if (!cleaned) return { firstName: "", lastName: "" };
    const parts = cleaned.split(/\s+/);
    const firstName = parts[0] || "";
    const lastName = parts.slice(1).join(" ");
    return { firstName, lastName };
}

function extractCustomerId(payload = {}) {
    return String(
        payload?.id ||
        payload?.customer_id ||
        payload?.data?.id ||
        payload?.data?.customer_id ||
        payload?.data?.data?.id ||
        payload?.data?.data?.customer_id ||
        ""
    ).trim();
}

async function fetchBearerToken(vendorId = "default") {
    const cacheKey = String(vendorId);
    if (tokenCache[cacheKey]) {
        return tokenCache[cacheKey];
    }

    const envBearer = process.env.API_BEARER_TOKEN;
    if (isLikelyJwt(envBearer)) {
        tokenCache[cacheKey] = envBearer;
        return envBearer;
    }

    // Preferred auth path: request vendor-scoped JWT from an internal token broker.
    const brokerUrl = process.env.TOKEN_BROKER_URL;
    if (brokerUrl) {
        const brokerHeaders = { "Content-Type": "application/json" };
        const brokerApiKey = process.env.TOKEN_BROKER_API_KEY;
        if (brokerApiKey) {
            brokerHeaders["x-api-key"] = brokerApiKey;
        }

        const brokerTimeout = Number(process.env.TOKEN_BROKER_TIMEOUT_MS || 10000);
        try {
            const brokerResponse = await axios.post(
                brokerUrl,
                { vendor_id: cacheKey },
                { headers: brokerHeaders, timeout: brokerTimeout }
            );

            const brokerToken = readBrokerToken(brokerResponse.data || {});
            if (isLikelyJwt(brokerToken)) {
                tokenCache[cacheKey] = brokerToken;
                return brokerToken;
            }
        } catch (error) {
            // Ignore broker failure here and optionally try direct login fallback below.
        }
    }

    const allowDirectLoginFallback = String(process.env.ALLOW_DIRECT_LOGIN_FALLBACK || "false").toLowerCase() === "true";
    if (!allowDirectLoginFallback) {
        return null;
    }

    // Fallback path for testing only: direct vendor login using env credentials.
    const email = process.env[`API_EMAIL_${cacheKey}`] || process.env.API_EMAIL;
    const password = process.env[`API_PASSWORD_${cacheKey}`] || process.env.API_PASSWORD;
    if (!email || !password) {
        return null;
    }

    const baseURL = process.env.API_BASE_URL;
    const apiKey = process.env.API_KEY || process.env.API_TOKEN;
    const headers = { "Content-Type": "application/json" };
    if (apiKey) {
        headers.apikey = apiKey;
    }

    try {
        const response = await axios.post(
            `${baseURL}/api/login`,
            { email, password },
            { headers }
        );

        const token = readBrokerToken(response.data || {});

        if (isLikelyJwt(token)) {
            tokenCache[cacheKey] = token;
            return token;
        }
    } catch (error) {
        return null;
    }

    return null;
}

async function buildApiClient(requireBearer = false, vendorId = "default") {
    const baseURL = process.env.API_BASE_URL;
    const apiKey = process.env.API_KEY || process.env.API_TOKEN;
    const headers = { "Content-Type": "application/json" };

    if (apiKey) {
        headers.apikey = apiKey;
    }

    if (requireBearer) {
        const bearerToken = await fetchBearerToken(vendorId);
        if (bearerToken) {
            headers.Authorization = `Bearer ${bearerToken}`;
        }
    }

    return axios.create({ baseURL, headers });
}

async function lookupSalons(query = "") {
    const client = await buildApiClient(false);
    try {
        const response = await client.get("/api/get_all_salons");
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function lookupServices(vendorId) {
    const client = await buildApiClient(true, vendorId);
    try {
        const response = await client.post("/api/service_details", {
            vendor_id: vendorId,
            booking_number: "",
            search: "",
            category_name: ""
        });
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function checkAvailability(vendorId, bookingDate, staffId = "") {
    const client = await buildApiClient(true, vendorId);
    try {
        const response = await client.post("/api/booked_slots_v1", {
            booking_date: bookingDate,
            vendor_id: vendorId,
            staff_id: staffId
        });
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function lookupStaffSequence(vendorId) {
    const client = await buildApiClient(true, vendorId);
    try {
        const response = await client.post("/api/get_staffsequence", {
            vendor_id: String(vendorId)
        });
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function lookupTeamDetails(vendorId, bookingDate) {
    const client = await buildApiClient(true, vendorId);
    try {
        const response = await client.post("/api/team_details", {
            vendor_id: String(vendorId),
            search: "",
            page: 1,
            limit: "100000",
            is_teamdetails: 0,
            date: bookingDate || ""
        });
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function lookupSalonMeta(vendorId) {
    const cacheKey = String(vendorId);
    if (salonMetaCache[cacheKey]) {
        return salonMetaCache[cacheKey];
    }

    const client = await buildApiClient(true, vendorId);
    try {
        const response = await client.get(`/api/salon_data/${cacheKey}`);
        const data = response.data?.data || response.data || {};
        salonMetaCache[cacheKey] = data;
        return data;
    } catch (error) {
        return null;
    }
}

function pickSalonDialCode(meta = {}) {
    const bySalonPhone = extractDialCodeFromPhone(meta?.salon_phone);
    if (bySalonPhone) return bySalonPhone;

    const byPhone = extractDialCodeFromPhone(meta?.phone);
    if (byPhone) return byPhone;

    const byCountry = inferDialCodeFromCountry(meta?.country || meta?.country_name || "");
    if (byCountry) return byCountry;

    return null;
}

async function lookupCustomers(vendorId, search = "") {
    const client = await buildApiClient(true, vendorId);
    try {
        const response = await client.post("/api/client_details", {
            page: "1",
            limit: "100",
            vendor_id: String(vendorId),
            search: String(search || "")
        });
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function findExistingCustomer(vendorId, customer = {}) {
    const phoneDigits = normalizePhone(customer.phone);
    const fullName = String(customer.name || "").trim();
    const candidates = [];

    if (phoneDigits) {
        candidates.push(customer.phone);
        candidates.push(phoneDigits);
    }
    if (fullName) {
        candidates.push(fullName);
    }

    if (!candidates.length) return null;

    for (const search of candidates) {
        const result = await lookupCustomers(vendorId, search);
        if (result?.error) continue;

        const customers = firstDataArray(result);
        if (!customers.length) continue;

        const exactByPhone = customers.find((c) => normalizePhone(c?.phone) === phoneDigits);
        if (exactByPhone) return exactByPhone;

        const wanted = normalize(fullName);
        const byName = customers.find((c) => {
            const first = normalize(c?.first_name);
            const last = normalize(c?.last_name);
            const combined = `${first} ${last}`.trim();
            return wanted && (combined === wanted || combined.includes(wanted) || wanted.includes(combined));
        });
        if (byName) return byName;
    }

    return null;
}

async function createCustomer(vendorId, customer = {}) {
    const client = await buildApiClient(true, vendorId);
    const phone = String(customer.phone || "").trim();
    if (!phone) {
        return { error: "Customer phone is required to create profile." };
    }

    const nameParts = splitName(customer.name || "");
    const payload = {
        vendor_id: String(vendorId),
        first_name: nameParts.firstName || "Guest",
        last_name: nameParts.lastName || "",
        gender: "",
        dob: "",
        email: "",
        phone,
        client_type: "not vip"
    };

    try {
        const response = await client.post("/api/add_client", payload);
        return response.data;
    } catch (jsonError) {
        // Fallback for endpoints expecting multipart form-data.
        try {
            const form = new FormData();
            Object.entries(payload).forEach(([key, value]) => {
                form.append(key, value);
            });

            const response = await client.post("/api/add_client", form, {
                headers: {
                    ...form.getHeaders()
                }
            });
            return response.data;
        } catch (formError) {
            return { error: formError.message || jsonError.message };
        }
    }
}

function csvIncludes(csvValue, needle) {
    const parts = String(csvValue || "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
    return parts.includes(String(needle));
}

function activeStaffList(staffList) {
    return (Array.isArray(staffList) ? staffList : []).filter(
        (s) =>
            Number(s?.is_deleted || 0) === 0 &&
            (Number(s?.show_in_calandar || 0) === 1 || Number(s?.show_customer || 0) === 1)
    );
}

function serviceEligibleStaff(staffList, serviceId) {
    const active = activeStaffList(staffList);
    const mapped = active.filter((s) => s?.service_ids && csvIncludes(s.service_ids, serviceId));

    if (mapped.length) {
        const unassigned = active.filter((s) => !String(s?.service_ids || "").trim());
        return [...mapped, ...unassigned];
    }

    const withAny = active.filter((s) => String(s?.service_ids || "").trim().length > 0);
    if (withAny.length) {
        return withAny;
    }

    return active;
}

function serviceEligibleStaffForAll(staffList, serviceIds = []) {
    const ids = (Array.isArray(serviceIds) ? serviceIds : []).map((x) => String(x || "").trim()).filter(Boolean);
    if (!ids.length) return activeStaffList(staffList);

    const active = activeStaffList(staffList);
    const mapped = active.filter((s) => ids.every((id) => s?.service_ids && csvIncludes(s.service_ids, id)));

    if (mapped.length) {
        const unassigned = active.filter((s) => !String(s?.service_ids || "").trim());
        return [...mapped, ...unassigned];
    }

    return serviceEligibleStaff(staffList, ids[0]);
}

function matchesPreferredStaff(staff, preferredId = "", preferredLabel = "") {
    const sid = String(staff?.staff_id || staff?.id || "").trim();
    const staffName = [staff?.name, staff?.first_name, staff?.last_name].filter(Boolean).join(" ");
    const name = normalize(staffName);
    const id = String(preferredId || "").trim();
    const label = normalize(preferredLabel || "").trim();

    if (id && sid === id) return true;
    if (id && name.includes(`staff ${id}`)) return true;
    if (label && name.includes(label)) return true;
    return false;
}

function pickStaff(staffList, serviceId) {
    if (!Array.isArray(staffList) || !staffList.length) {
        return null;
    }

    // Only consider non-deleted staff that are visible in calendar or to customers
    const active = staffList.filter(
        (s) =>
            Number(s?.is_deleted || 0) === 0 &&
            (Number(s?.show_in_calandar || 0) === 1 || Number(s?.show_customer || 0) === 1)
    );

    // Prefer staff that are mapped to the requested service AND have a non-empty service list
    const withService = active.find(
        (s) => s?.service_ids && csvIncludes(s.service_ids, serviceId)
    );
    if (withService) return withService;

    // Fall back to any active staff that has at least one service assigned
    const withAnyService = active.find((s) => String(s?.service_ids || "").trim().length > 0);
    if (withAnyService) return withAnyService;

    // Last resort: any visible staff even without services
    return active[0] || null;
}

function firstDataArray(payload) {
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload?.data)) return payload.data;
    return [];
}

async function resolveServiceForVendor(vendorId, requestedName = "") {
    const servicesResult = await lookupServices(vendorId);
    if (servicesResult?.error) {
        return { error: servicesResult.error };
    }

    const services = firstDataArray(servicesResult);
    if (!services.length) {
        return { error: "No services are configured for this salon." };
    }

    const wanted = normalize(requestedName);
    const exact = services.find((item) => normalize(item.service) === wanted);
    const partial = services.find((item) => normalize(item.service).includes(wanted) || wanted.includes(normalize(item.service)));
    const category = services.find((item) => normalize(item.category) === wanted);
    const fallback = services[0];

    return exact || partial || category || fallback;
}

async function createBooking(payload, vendorId = "default") {
    const client = await buildApiClient(true, vendorId);
    try {
        const response = await client.post("/api/insert_booking/v1", payload);
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

function telnyxEvent(req = {}) {
    const body = req?.body || {};
    if (body?.data && typeof body.data === "object") {
        return body.data;
    }
    return body;
}

function telnyxPayload(req = {}) {
    const body = req?.body || {};
    const event = telnyxEvent(req);

    // Telnyx may send either { data: { event_type, payload } } or a raw payload object.
    if (event?.payload && typeof event.payload === "object") {
        return event.payload;
    }
    if (body?.payload && typeof body.payload === "object") {
        return body.payload;
    }
    return event && typeof event === "object" ? event : {};
}

function telnyxEventType(req = {}, payload = {}) {
    const body = req?.body || {};
    const event = telnyxEvent(req);
    const eventType = String(
        event?.event_type ||
        body?.event_type ||
        body?.type ||
        payload?.event_type ||
        ""
    ).trim();

    if (eventType) return eventType;

    // Fallback for payload-only call-control webhooks.
    const state = String(payload?.state || "").toLowerCase();
    const direction = String(payload?.direction || "").toLowerCase();
    if (state === "parked" && direction === "incoming") {
        return "call.initiated";
    }
    return "";
}

function telnyxSessionId(payload = {}) {
    return String(
        payload?.call_session_id ||
        payload?.call_leg_id ||
        payload?.call_control_id ||
        ""
    ).trim();
}

function telnyxCallerText(payload = {}) {
    const transcript =
        payload?.transcription_data?.transcript ||
        payload?.speech_to_text?.transcript ||
        payload?.speech?.alternatives?.[0]?.transcript ||
        payload?.gathered_speech ||
        payload?.digits ||
        "";
    return String(transcript || "").trim();
}

async function telnyxCallControl(callControlId, action, body = {}) {
    if (!TELNYX_API_KEY || !callControlId) return;
    const url = `${TELNYX_API_BASE}/calls/${encodeURIComponent(callControlId)}/actions/${action}`;
    await axios.post(url, body, {
        headers: {
            Authorization: `Bearer ${TELNYX_API_KEY}`,
            "Content-Type": "application/json"
        },
        timeout: 15000
    });
}

async function telnyxSpeakAndGather(callControlId, text) {
    const prompt = String(text || "I did not catch that. Please say that again.");
    // Use gather_using_speak so caller can answer naturally after each assistant turn.
    await telnyxCallControl(callControlId, "gather_using_speak", {
        payload: prompt,
        voice: TELNYX_VOICE,
        language: "en-US",
        input: ["speech"],
        max: 1,
        timeout_millis: 7000
    });
}

async function runBookingTurn({ sessionId, message, salonId, salonName, salonPhoneNumber }) {
    const url = `http://127.0.0.1:${activePort}/api/voice/booking`;
    const response = await axios.post(
        url,
        { sessionId, message, salonId, salonName, salonPhoneNumber },
        { headers: { "Content-Type": "application/json" }, timeout: 20000 }
    );
    return response.data;
}

app.get("/", (req, res) => {
    res.json({ status: "ok", message: "AI Receptionist is running" });
});

app.post("/api/voice/booking", async (req, res) => {
  const { sessionId = "default", message = "", salonPhoneNumber = "", salonId = "", salonName = "" } = req.body;
  const session = getSession(sessionId);

  // If salon info is provided (from incoming call), set it immediately
  if (!session.salon && (salonPhoneNumber || salonId || salonName)) {
    session.salon = {
      id: salonId || null,
      phone: salonPhoneNumber || null,
      name: salonName || null
    };
  }

  const input = normalize(message);
    const hintedDate = extractDate(message);
    const hintedTime = extractTime(message);
    if (hintedDate) session.date = hintedDate;
    if (hintedTime) session.time = hintedTime;
  const intent = input.includes("book") || input.includes("appointment") || input.includes("schedule")
    ? "booking"
    : "general";

  session.history.push({ role: "user", text: message });

    if (isRescheduleOrCancelIntent(input)) {
        if (!session.salon?.phone && session.salon?.id) {
            const salonMeta = await lookupSalonMeta(session.salon.id);
            const metaPhone = salonMeta?.salon_phone || salonMeta?.phone || "";
            if (metaPhone) {
                session.salon = { ...(session.salon || {}), phone: metaPhone };
            }
        }
        const action = /\bcancel|cancellation|cancelled\b/i.test(input) ? "cancel" : "reschedule";
        const reply = buildDirectCallReply(action, session.salon || {});
        session.history.push({ role: "assistant", text: reply });
        return res.json({ reply, step: session.step, session });
    }

    const staffPreference = extractStaffPreference(message);
    if (staffPreference?.staffId) {
        session.preferredStaffId = String(staffPreference.staffId);
        session.preferredStaffLabel = staffPreference.label;
    }

  if (session.step === "greeting") {
    // Always greet first
    if (!session.greeted) {
      session.greeted = true;
      const salonGreeting = session.salon 
                ? `Hi there! Thanks for calling ${session.salon.name}!` 
                : "Hi there! Thanks for calling!";
      session.history.push({
        role: "assistant",
                text: `${salonGreeting} I would love to help you book your perfect appointment today.`
      });
      return res.json({
                reply: `${salonGreeting} I would love to help you book your perfect appointment today.`,
        step: session.step,
        session
      });
    }

    // Now check if they want to book
    if (intent === "booking") {
      // If salon is already known, try matching service directly from this utterance.
      if (session.salon) {
        const vendorId = session.salon?.id || "2";
        const servicesResult = await lookupServices(vendorId);
        if (!servicesResult?.error) {
            const services = firstDataArray(servicesResult);
            const requested = parseRequestedServices(services, message);
            if (requested.length > 1) {
                session.selectedServices = requested;
                session.serviceCandidates = [];
                session.serviceCandidate = null;
                session.step = "confirm_service";
                const names = serviceNamesLabel(requested);
                const totalPrice = serviceTotalAmount(requested).toFixed(2);
                const reply = `I found ${names}. Total price is ${totalPrice}. Are these the services you want?`;
                session.history.push({ role: "assistant", text: reply });
                return res.json({ reply, step: session.step, session });
            }

            if (requested.length === 1) {
                session.serviceCandidates = requested;
                session.serviceCandidate = requested[0];
                session.selectedServices = [];
                session.step = "confirm_service";
                const svc = requested[0];
                const reply = `I found ${svc.service}. The service price is ${serviceDisplayPrice(svc)}. Is this the service you want?`;
                session.history.push({ role: "assistant", text: reply });
                return res.json({ reply, step: session.step, session });
            }
        }

        session.step = "select_service";
                const dateNote = session.date && !session.time
                        ? ` Sure, I noted ${session.date}.`
                        : "";
        session.history.push({
          role: "assistant",
                    text: `Great!${dateNote} What service would you like?`
        });
        return res.json({
                    reply: `Great!${dateNote} What service would you like?`,
          step: session.step,
          session
        });
      }

      session.step = "select_salon";
      session.history.push({
        role: "assistant",
        text: "I can help you book an appointment. Which salon would you like to book with?"
      });
      return res.json({
        reply: "I can help you book an appointment. Which salon would you like to book with?",
        step: session.step,
        session
      });
    }

    // Not asking to book, ask again
    session.history.push({
      role: "assistant",
      text: "Would you like to book an appointment?"
    });
    return res.json({
      reply: "Would you like to book an appointment?",
      step: session.step,
      session
    });
  }

    if (session.step === "select_salon") {
        const salon = extractSalon(input);
        if (salon) {
            session.salon = salon;
            session.step = "select_service";
            session.history.push({
                role: "assistant",
                text: "Great. What service would you like?"
            });
            return res.json({
                reply: "Great. What service would you like?",
                step: session.step,
                session
            });
        }

        session.history.push({
            role: "assistant",
            text: "I did not catch the salon. Please tell me the salon name or salon ID."
        });
        return res.json({
            reply: "I did not catch the salon. Please tell me the salon name or salon ID.",
            step: session.step,
            session
        });
    }

    if (session.step === "select_service") {
        const vendorId = session.salon?.id || "2";
        const servicesResult = await lookupServices(vendorId);
        if (servicesResult?.error) {
            const reply = `I could not load service list right now: ${servicesResult.error}`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        const services = firstDataArray(servicesResult);
        const requested = parseRequestedServices(services, message);
        const candidates = findServiceCandidates(services, message);
        if (!requested.length && !candidates.length) {
            session.history.push({
                role: "assistant",
                text: "I could not match that to a service. Please say the service name, for example acrylic nails, manicure, haircut, or facial."
            });
            return res.json({
                reply: "I could not match that to a service. Please say the service name, for example acrylic nails, manicure, haircut, or facial.",
                step: session.step,
                session
            });
        }

        if (requested.length > 1) {
            session.selectedServices = requested;
            session.serviceCandidates = [];
            session.serviceCandidate = null;
            session.step = "confirm_service";
            const names = serviceNamesLabel(requested);
            const totalPrice = serviceTotalAmount(requested).toFixed(2);
            const reply = `I found ${names}. Total price is ${totalPrice}. Are these the services you want?`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        if (requested.length === 1) {
            session.serviceCandidates = requested;
            session.serviceCandidate = requested[0];
            session.selectedServices = [];
            session.step = "confirm_service";
            const svc = session.serviceCandidate;
            const price = serviceDisplayPrice(svc);
            const reply = `I found ${svc.service}. The service price is ${price}. Is this the service you want?`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        session.serviceCandidates = candidates;
        session.serviceCandidate = session.serviceCandidates[0];
        session.selectedServices = [];
        session.step = "confirm_service";

        if (session.serviceCandidates.length === 1) {
            const svc = session.serviceCandidate;
            const price = serviceDisplayPrice(svc);
            const reply = `I found ${svc.service}. The service price is ${price}. Is this the service you want?`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        const options = session.serviceCandidates
            .map((s, idx) => `${idx + 1}. ${s.service} (${serviceDisplayPrice(s)})`)
            .join("; ");
        const reply = `I found multiple matching services: ${options}. Please tell me the exact service by number or by full service name.`;
        session.history.push({ role: "assistant", text: reply });
        return res.json({ reply, step: session.step, session });
    }

    if (session.step === "confirm_service") {
        const yes = input.includes("yes") || input.includes("correct") || input.includes("right") || input.includes("book this");
        const no = input.includes("no") || input.includes("different") || input.includes("other");

        const candidateCount = Array.isArray(session.serviceCandidates) ? session.serviceCandidates.length : 0;
        const selectedCount = Array.isArray(session.selectedServices) ? session.selectedServices.length : 0;

        if (yes && selectedCount > 1) {
            session.services = session.selectedServices;
            session.service = session.services[0];
            const dateFromSameMessage = extractDate(message);
            const timeFromSameMessage = extractTime(message);
            if (dateFromSameMessage) session.date = dateFromSameMessage;
            if (timeFromSameMessage) session.time = timeFromSameMessage;

            if (session.date && session.time) {
                session.step = "collect_customer_name";
                const reply = `Perfect. ${serviceNamesLabel(session.services)} selected. Total price is ${serviceTotalAmount(session.services).toFixed(2)}. Please share your name.`;
                session.history.push({ role: "assistant", text: reply });
                return res.json({ reply, step: session.step, session });
            }

            session.step = "select_datetime";
            const reply = `Perfect. ${serviceNamesLabel(session.services)} selected. Total price is ${serviceTotalAmount(session.services).toFixed(2)}. ${buildDateTimePrompt(session)}`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        if (yes && session.serviceCandidate && candidateCount <= 1) {
            session.services = [session.serviceCandidate];
            session.service = session.serviceCandidate;
            const dateFromSameMessage = extractDate(message);
            const timeFromSameMessage = extractTime(message);
            if (dateFromSameMessage) session.date = dateFromSameMessage;
            if (timeFromSameMessage) session.time = timeFromSameMessage;

            if (session.date && session.time) {
                session.step = "collect_customer_name";
                const reply = `Perfect. ${session.service.service} selected. The service price is ${serviceDisplayPrice(session.service)}. Please share your name.`;
                session.history.push({ role: "assistant", text: reply });
                return res.json({ reply, step: session.step, session });
            }

            session.step = "select_datetime";
            const reply = `Perfect. ${session.service.service} selected. The service price is ${serviceDisplayPrice(session.service)}. ${buildDateTimePrompt(session)}`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        const choice = input.match(/\b(\d{1,2})\b/);
        if (choice && Array.isArray(session.serviceCandidates)) {
            const idx = Number(choice[1]) - 1;
            const picked = session.serviceCandidates[idx];
            if (picked) {
                session.serviceCandidate = picked;
                session.services = [picked];
                session.service = picked;
                session.selectedServices = [];
                session.step = "select_datetime";
                const reply = `Great. ${picked.service} selected. The service price is ${serviceDisplayPrice(picked)}. ${buildDateTimePrompt(session)}`;
                session.history.push({ role: "assistant", text: reply });
                return res.json({ reply, step: session.step, session });
            }
        }

        if (Array.isArray(session.serviceCandidates) && session.serviceCandidates.length > 1) {
            const exactByName = session.serviceCandidates.find(
                (svc) => normalize(svc?.service) === normalize(message)
            );
            if (exactByName) {
                session.serviceCandidate = exactByName;
                session.services = [exactByName];
                session.service = exactByName;
                session.selectedServices = [];
                session.step = "select_datetime";
                const reply = `Great. ${exactByName.service} selected. The service price is ${serviceDisplayPrice(exactByName)}. ${buildDateTimePrompt(session)}`;
                session.history.push({ role: "assistant", text: reply });
                return res.json({ reply, step: session.step, session });
            }
        }

        if (no) {
            session.step = "select_service";
            session.selectedServices = [];
            session.services = [];
            const reply = "No problem. Please tell me the service again using a couple of words from the service name.";
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        if (selectedCount > 1) {
            const reply = `Please confirm these services: ${serviceNamesLabel(session.selectedServices)}. Total price is ${serviceTotalAmount(session.selectedServices).toFixed(2)}. Say yes to continue.`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        if (candidateCount > 1 && Array.isArray(session.serviceCandidates)) {
            const options = session.serviceCandidates
                .map((s, idx) => `${idx + 1}. ${s.service} (${serviceDisplayPrice(s)})`)
                .join("; ");
            const reply = `Please choose the exact service: ${options}. Tell me the number or full service name.`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        if (session.serviceCandidate) {
            const svc = session.serviceCandidate;
            const reply = `Please confirm: ${svc.service}. The service price is ${serviceDisplayPrice(svc)}. Say yes.`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        session.step = "select_service";
        const reply = "Please tell me the service you want.";
        session.history.push({ role: "assistant", text: reply });
        return res.json({ reply, step: session.step, session });
    }

    if (session.step === "select_datetime") {
        const date = extractDate(input);
        const time = extractTime(input);

        if (date || time) {
            if (date) session.date = date;
            if (time) session.time = time;

            if (!session.date || !session.time) {
                const reply = !session.date
                    ? "Thanks. I still need the date."
                    : "Thanks. I still need the time.";
                session.history.push({ role: "assistant", text: reply });
                return res.json({ reply, step: session.step, session });
            }

            session.step = "collect_customer_name";
            session.history.push({
                role: "assistant",
                text: "Thanks. Please share your name."
            });
            return res.json({
                reply: "Thanks. Please share your name.",
                step: session.step,
                session
            });
        }

        session.history.push({
            role: "assistant",
            text: "I did not catch the date or time. Please tell me a date and time such as 2026-07-10 at 10:30."
        });
        return res.json({
            reply: "I did not catch the date or time. Please tell me a date and time such as 2026-07-10 at 10:30.",
            step: session.step,
            session
        });
    }

    if (session.step === "collect_customer_name") {
        const customer = extractCustomer(message);
        session.customer = {
            ...(session.customer || {}),
            name: customer?.name || session.customer?.name || null,
            phone: customer?.phone || session.customer?.phone || null
        };

        if (!session.customer.name) {
            const reply = "I did not catch your name. Please tell me your name.";
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        if (session.customer.phone) {
            const vendorId = session.salon?.id || "2";
            const salonMeta = await lookupSalonMeta(vendorId);
            const salonDialCode = pickSalonDialCode(salonMeta || {});
            session.customer.phone = applyDialCodeToPhone(session.customer.phone, salonDialCode);
            session.step = "confirm";
            const reply = `Great, ${session.customer.name}. I have your appointment request. Shall I confirm it now?`;
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        session.step = "collect_customer_phone";
        const reply = `Thanks, ${session.customer.name}. Please share your mobile number.`;
        session.history.push({ role: "assistant", text: reply });
        return res.json({ reply, step: session.step, session });
    }

    if (session.step === "collect_customer_phone") {
        const customer = extractCustomer(message);
        const vendorId = session.salon?.id || "2";
        const salonMeta = await lookupSalonMeta(vendorId);
        const salonDialCode = pickSalonDialCode(salonMeta || {});

        const normalizedPhone = customer?.phone
            ? applyDialCodeToPhone(customer.phone, salonDialCode)
            : null;

        session.customer = {
            ...(session.customer || {}),
            phone: normalizedPhone || session.customer?.phone || null,
            name: session.customer?.name || customer?.name || null
        };

        if (!session.customer.phone) {
            const reply = "I did not catch your mobile number. Please share the number with country code if available.";
            session.history.push({ role: "assistant", text: reply });
            return res.json({ reply, step: session.step, session });
        }

        session.step = "confirm";
        const reply = `Great, ${session.customer.name}. I have your appointment request. Shall I confirm it now?`;
        session.history.push({ role: "assistant", text: reply });
        return res.json({ reply, step: session.step, session });
    }

    if (session.step === "confirm") {
        if (input.includes("yes") || input.includes("confirm") || input.includes("book")) {
            const vendorId = session.salon?.id || "2";
            let bookingServices = Array.isArray(session.services) && session.services.length
                ? session.services
                : [];

            if (!bookingServices.length) {
                const resolvedService = session.service?.id
                    ? session.service
                    : await resolveServiceForVendor(vendorId, session.service?.name || "");
                if (resolvedService?.error) {
                    const message = `I could not confirm because service data was unavailable: ${resolvedService.error}`;
                    session.history.push({ role: "assistant", text: message });
                    return res.json({ reply: message, step: session.step, session });
                }
                bookingServices = [resolvedService];
            }

            bookingServices = dedupeServicesById(bookingServices);
            if (!bookingServices.length) {
                const message = "I could not confirm because no valid service is selected.";
                session.history.push({ role: "assistant", text: message });
                return res.json({ reply: message, step: session.step, session });
            }

            const startTime = session.time || "10:00";
            const totalDurationMinutes = serviceTotalDuration(bookingServices);
            const duration = String(totalDurationMinutes || Number(bookingServices[0]?.duration || 30));
            const endTime = addMinutesToTime(startTime, Number(duration));
            const bookingDate = formatBookingDate(session.date) || "01-01-2026";
            const serviceIds = bookingServices.map((s) => String(s?.id || "").trim()).filter(Boolean);
            const serviceId = serviceIds[0] || "";

            const staffResult = await lookupStaffSequence(vendorId);
            if (staffResult?.error) {
                const message = `I could not confirm because staff data was unavailable: ${staffResult.error}`;
                session.history.push({ role: "assistant", text: message });
                return res.json({ reply: message, step: session.step, session });
            }

            let staffList = firstDataArray(staffResult);
            let candidateStaff = serviceEligibleStaffForAll(staffList, serviceIds);

            if (!candidateStaff.length) {
                const teamResult = await lookupTeamDetails(vendorId, bookingDate);
                if (!teamResult?.error) {
                    const teamStaff = firstDataArray(teamResult);
                    staffList = teamStaff;
                    candidateStaff = serviceEligibleStaffForAll(teamStaff, serviceIds);
                }
            }

            const preferredId = String(session.preferredStaffId || "").trim();
            const preferredLabel = String(session.preferredStaffLabel || "").trim();
            if (preferredId) {
                candidateStaff.sort((a, b) => {
                    const aMatch = matchesPreferredStaff(a, preferredId, preferredLabel);
                    const bMatch = matchesPreferredStaff(b, preferredId, preferredLabel);
                    if (aMatch && !bMatch) return -1;
                    if (bMatch && !aMatch) return 1;
                    return 0;
                });
            }

            let chosenStaff = null;
            let selectedStaffAvailability = null;

            for (const staff of candidateStaff) {
                const currentStaffId = String(staff?.staff_id || staff?.id || "").trim();
                if (!currentStaffId) continue;
                const availability = await checkAvailability(vendorId, bookingDate, currentStaffId);
                if (availability?.error) continue;

                const booked = availability?.data?.BookedData || availability?.BookedData || [];
                const conflict = booked.find((item) => {
                    const range = parseBookedTimeRange(item?.booking_time || "");
                    return hasTimeOverlap(startTime, endTime, range.start, range.end);
                });

                if (!conflict) {
                    chosenStaff = staff;
                    selectedStaffAvailability = availability;
                    break;
                }
            }

            const staffId = String(chosenStaff?.staff_id || chosenStaff?.id || "").trim();
            if (!staffId) {
                const firstStaffId = String(candidateStaff?.[0]?.staff_id || candidateStaff?.[0]?.id || "").trim();
                const fallbackAvailability = firstStaffId ? await checkAvailability(vendorId, bookingDate, firstStaffId) : null;
                const booked = fallbackAvailability?.data?.BookedData || fallbackAvailability?.BookedData || [];
                const salonMeta = await lookupSalonMeta(vendorId);
                const workingWindow = parseWorkingWindow(salonMeta?.working_hours, bookingDate);
                const suggestions = suggestStartTimes(booked, startTime, Number(duration), workingWindow, 3);

                const message = suggestions.length
                    ? `No staff are available at that time. Available times on ${bookingDate} are ${suggestions.join(", ")}. Please pick one.`
                    : "No staff are available at the requested time. Please share another date and time.";
                session.step = "select_datetime";
                session.history.push({ role: "assistant", text: message });
                return res.json({ reply: message, step: session.step, session });
            }

            const existingCustomer = await findExistingCustomer(vendorId, session.customer || {});
            let customerId = String(existingCustomer?.id || existingCustomer?.customer_id || "").trim();

            if (customerId) {
                session.customer = {
                    ...(session.customer || {}),
                    id: customerId,
                    existing: true,
                    first_name: existingCustomer?.first_name,
                    last_name: existingCustomer?.last_name
                };
            } else {
                const createdCustomer = await createCustomer(vendorId, session.customer || {});
                const createdCustomerId = extractCustomerId(createdCustomer);
                const nameParts = splitName(session.customer?.name || "");
                session.customer = {
                    ...(session.customer || {}),
                    id: createdCustomerId,
                    existing: false,
                    created: Boolean(createdCustomerId),
                    first_name: nameParts.firstName,
                    last_name: nameParts.lastName
                };
                customerId = createdCustomerId;
            }

            const bookingPayload = {
                booking_date: bookingDate,
                booking_status: "booked",
                booking_time: JSON.stringify({ startTime, endTime }),
                customer_id: customerId,
                description: "",
                discount_percentage: JSON.stringify({ amount: "0", highest: "0", code: "" }),
                discount_amount: "0",
                duration,
                grand_total: String(serviceTotalAmount(bookingServices)),
                guest_id: "",
                paid_amount: "0",
                service_id: serviceIds.join(","),
                staff_booking: JSON.stringify(bookingServices.map((svc) => ({
                    staff_id: staffId,
                    service_id: String(svc?.id || ""),
                    price: String(resolveServiceAmount(svc)),
                    duration: String(svc?.duration || 30)
                }))),
                staff_id: bookingServices.map(() => staffId).join(","),
                sub_total: String(serviceTotalAmount(bookingServices)),
                tax_amount: 0,
                vendor_id: String(vendorId),
                is_visit: "yes",
                booked_by: "voice",
                is_fix_discount: "false",
                number_of_guests: 0,
                coupon_code: "",
                is_special: 0
            };

            const bookingResult = await createBooking(bookingPayload, vendorId);

            if (bookingResult.error) {
                session.history.push({
                    role: "assistant",
                    text: `I could not complete the booking because of an API error: ${bookingResult.error}`
                });
                return res.json({
                    reply: `I could not complete the booking because of an API error: ${bookingResult.error}`,
                    step: session.step,
                    session
                });
            }

            session.step = "done";
            const bookedStaffId = String(chosenStaff?.staff_id || chosenStaff?.id || "");
            const usedAlternative = session.preferredStaffId && !matchesPreferredStaff(chosenStaff, session.preferredStaffId, session.preferredStaffLabel);
            const bookedServicesSummary = buildServiceTimeSummary(bookingServices, startTime);
            const servicesLine = bookedServicesSummary.length
                ? ` Booked services: ${bookedServicesSummary.join(", ")}.`
                : "";
            const closingLine = session.salon?.name
                ? ` Thanks for calling ${session.salon.name}. For reschedule or cancellation, please call the salon directly. Have a lovely day!`
                : " Thanks for calling. For reschedule or cancellation, please call the salon directly. Have a lovely day!";
            const finalReply = (usedAlternative
                ? `Your requested ${session.preferredStaffLabel || `staff ${session.preferredStaffId}`} was unavailable, so I booked you with staff ${bookedStaffId}. Your booking request has been created.`
                : "Your booking request has been created.") + servicesLine + closingLine;
            session.history.push({
                role: "assistant",
                text: finalReply
            });
            return res.json({
                reply: finalReply,
                step: session.step,
                session,
                booking: bookingResult
            });
        }

        const closingLine = session.salon?.name
            ? ` Thanks for calling ${session.salon.name}. Have a lovely day!`
            : " Thanks for calling. Have a lovely day!";
        const cancelReply = `No problem. I did not confirm the booking.${closingLine}`;
        session.history.push({
            role: "assistant",
            text: cancelReply
        });
        return res.json({
            reply: cancelReply,
            step: session.step,
            session
        });
    }

    res.json({
        reply: "I can help with salon bookings.",
        step: session.step,
        session
    });
});

app.get("/api/voice/health", (req, res) => {
    res.json({ status: "ok" });
});

app.post("/api/telnyx/webhook", async (req, res) => {
    // Acknowledge webhook quickly; then process call-control actions.
    res.status(200).json({ ok: true });

    try {
        const payload = telnyxPayload(req);
        const eventType = telnyxEventType(req, payload);
        const callControlId = String(payload?.call_control_id || "").trim();
        const sessionId = `telnyx-${telnyxSessionId(payload)}`;
        console.log("Telnyx event received", {
            eventType,
            callControlId,
            callSessionId: telnyxSessionId(payload),
            state: payload?.state || null,
            direction: payload?.direction || null
        });
        if (!callControlId || !sessionId) return;

        if (eventType === "call.initiated") {
            await telnyxCallControl(callControlId, "answer", {});

            const firstTurn = await runBookingTurn({
                sessionId,
                message: "hello",
                salonId: DEFAULT_SALON_ID,
                salonName: DEFAULT_SALON_NAME,
                salonPhoneNumber: String(payload?.to || "")
            });
            await telnyxSpeakAndGather(callControlId, firstTurn?.reply || "Hello, how can I help you today?");
            return;
        }

        if (eventType === "call.gather.ended" || eventType === "call.speech.recognized") {
            const userText = telnyxCallerText(payload);
            if (!userText) {
                await telnyxSpeakAndGather(callControlId, "Sorry, I did not catch that. Please say that again.");
                return;
            }

            const turn = await runBookingTurn({
                sessionId,
                message: userText,
                salonId: DEFAULT_SALON_ID,
                salonName: DEFAULT_SALON_NAME,
                salonPhoneNumber: String(payload?.to || "")
            });

            const reply = turn?.reply || "Sorry, I could not process that.";
            if (String(turn?.step || "") === "done") {
                await telnyxCallControl(callControlId, "speak", {
                    payload: reply,
                    voice: TELNYX_VOICE,
                    language: "en-US"
                });
                await telnyxCallControl(callControlId, "hangup", {});
                return;
            }

            await telnyxSpeakAndGather(callControlId, reply);
        }
    } catch (error) {
        console.error("Telnyx webhook error:", error?.response?.data || error.message);
    }
});

function startServer(port = process.env.PORT || 3000) {
    activePort = Number(port || process.env.PORT || 3000);
    return app.listen(port, () => {
        console.log(`Server running on port ${port}`);
    });
}

if (require.main === module) {
    startServer();
}

module.exports = { app, startServer };