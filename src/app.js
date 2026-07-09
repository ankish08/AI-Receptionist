const express = require("express");
const axios = require("axios");
require("dotenv").config();

const app = express();
app.use(express.json());

const sessions = new Map();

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

function extractSalon(text) {
    const match = text.match(/salon\s*(?:id|#)?\s*(\d+)/i);
    if (match) return { id: match[1] };
    if (text.includes("downtown")) return { name: "Downtown Salon" };
    if (text.includes("crystal")) return { name: "Crystal Salon" };
    return null;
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

function extractDate(text) {
    const match = text.match(/(\d{4}-\d{2}-\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})/);
    return match ? match[1] : null;
}

function extractTime(text) {
    const match = text.match(/(\d{1,2}:\d{2})/);
    return match ? match[1] : null;
}

function extractCustomer(text) {
    const phoneMatch = text.match(/(\+?\d[\d\s()-]{6,}\d)/);
    const nameMatch = text.match(/my name is ([a-zA-Z\s]+)/i);

    return {
        name: nameMatch ? nameMatch[1].trim() : null,
        phone: phoneMatch ? phoneMatch[1].trim() : null
    };
}

function buildApiClient() {
    const baseURL = process.env.API_BASE_URL;
    const token = process.env.API_TOKEN;

    return axios.create({
        baseURL,
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json"
        }
    });
}

async function lookupSalons(query = "") {
    const client = buildApiClient();
    try {
        const response = await client.get("/api/get_all_salons");
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function lookupServices(vendorId) {
    const client = buildApiClient();
    try {
        const response = await client.post("/api/service_details", {
            vendor_id: vendorId,
            booking: "",
            search: "",
            category_name: ""
        });
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
}

async function checkAvailability(vendorId, bookingDate, staffId = "") {
    const client = buildApiClient();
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

async function createBooking(payload) {
    const client = buildApiClient();
    try {
        const response = await client.post("/api/insert_booking", payload);
        return response.data;
    } catch (error) {
        return { error: error.message };
    }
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
  const intent = input.includes("book") || input.includes("appointment") || input.includes("schedule")
    ? "booking"
    : "general";

  session.history.push({ role: "user", text: message });

  if (session.step === "greeting") {
    // Always greet first
    if (!session.greeted) {
      session.greeted = true;
      const salonGreeting = session.salon 
        ? `Welcome to ${session.salon.name}!` 
        : "Hello! Welcome!";
      session.history.push({
        role: "assistant",
        text: `${salonGreeting} How can I help you today?`
      });
      return res.json({
        reply: `${salonGreeting} How can I help you today?`,
        step: session.step,
        session
      });
    }

    // Now check if they want to book
    if (intent === "booking") {
      // If salon is already known, skip to service selection
      if (session.salon) {
        session.step = "select_service";
        session.history.push({
          role: "assistant",
          text: `Great! What service would you like today?`
        });
        return res.json({
          reply: `Great! What service would you like today?`,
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
                text: "Great. What service would you like today?"
            });
            return res.json({
                reply: "Great. What service would you like today?",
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
        const service = extractService(input);
        if (service) {
            session.service = service;
            session.step = "select_datetime";
            session.history.push({
                role: "assistant",
                text: "Perfect. What date and time would you like?"
            });
            return res.json({
                reply: "Perfect. What date and time would you like?",
                step: session.step,
                session
            });
        }

        session.history.push({
            role: "assistant",
            text: "I did not catch the service. Please tell me the service you want, such as haircut or facial."
        });
        return res.json({
            reply: "I did not catch the service. Please tell me the service you want, such as haircut or facial.",
            step: session.step,
            session
        });
    }

    if (session.step === "select_datetime") {
        const date = extractDate(input);
        const time = extractTime(input);

        if (date || time) {
            session.date = date;
            session.time = time;
            session.step = "collect_customer";
            session.history.push({
                role: "assistant",
                text: "Thanks. Please give me your name and phone number so I can confirm the booking."
            });
            return res.json({
                reply: "Thanks. Please give me your name and phone number so I can confirm the booking.",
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

    if (session.step === "collect_customer") {
        const customer = extractCustomer(input);
        session.customer = customer;

        if (session.customer.name && session.customer.phone) {
            session.step = "confirm";
            session.history.push({
                role: "assistant",
                text: `Great, ${session.customer.name}. I have your appointment request. Shall I confirm it now?`
            });
            return res.json({
                reply: `Great, ${session.customer.name}. I have your appointment request. Shall I confirm it now?`,
                step: session.step,
                session
            });
        }

        session.history.push({
            role: "assistant",
            text: "I still need your name and phone number to finish the booking."
        });
        return res.json({
            reply: "I still need your name and phone number to finish the booking.",
            step: session.step,
            session
        });
    }

    if (session.step === "confirm") {
        if (input.includes("yes") || input.includes("confirm") || input.includes("book")) {
            const bookingPayload = {
                booking_date: session.date || "01-01-2026",
                booking_status: "booked",
                booking_time: JSON.stringify({ startTime: session.time || "10:00", endTime: "10:30" }),
                customer_id: "",
                description: "",
                discount_percentage: JSON.stringify({ amount: "0", highest: "0", code: "" }),
                discount_amount: "0",
                duration: "30",
                grand_total: "0",
                guest_id: session.customer?.phone || "0",
                paid_amount: "0",
                service_id: "1",
                staff_booking: JSON.stringify([{ staff_id: "1", service_id: "1", price: "0", duration: "30" }]),
                staff_id: "1",
                sub_total: "0",
                tax_amount: 0,
                vendor_id: session.salon?.id || "2",
                is_visit: "yes",
                booked_by: "voice",
                is_fix_discount: "false",
                number_of_guests: 0,
                coupon_code: "",
                is_special: 0
            };

            const bookingResult = await createBooking(bookingPayload);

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
            session.history.push({
                role: "assistant",
                text: "Your booking request has been created."
            });
            return res.json({
                reply: "Your booking request has been created.",
                step: session.step,
                session,
                booking: bookingResult
            });
        }

        session.history.push({
            role: "assistant",
            text: "No problem. I did not confirm the booking."
        });
        return res.json({
            reply: "No problem. I did not confirm the booking.",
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

function startServer(port = process.env.PORT || 3000) {
    return app.listen(port, () => {
        console.log(`Server running on port ${port}`);
    });
}

if (require.main === module) {
    startServer();
}

module.exports = { app, startServer };