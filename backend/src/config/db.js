const mongoose = require("mongoose");
const config = require("./env");

mongoose.set("strictQuery", true);

async function connectDB(uri = config.mongoUri) {
    await mongoose.connect(uri, {
        maxPoolSize: config.mongoMaxPool,
        serverSelectionTimeoutMS: 10000,
        socketTimeoutMS: 45000,
        waitQueueTimeoutMS: 10000,
        // Indexes are created by `npm run migrate` in production.
        autoIndex: !config.isProd,
    });
    return mongoose.connection;
}

module.exports = connectDB;
