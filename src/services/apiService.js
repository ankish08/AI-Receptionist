const axios = require("axios");
const config = require("../config/config");

const api = axios.create({
    baseURL: config.API_BASE_URL,
    headers: {
        Authorization: `Bearer ${config.API_TOKEN}`,
        "Content-Type": "application/json"
    }
});

module.exports = api;