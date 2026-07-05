@echo off
title WhatsApp Bot Server
echo ===================================================
echo             WHATSAPP BOT SERVER RUNNING
echo ===================================================
echo  * This window must remain open for the bot to run.
echo  * To stop the bot, simply close this window.
echo ===================================================
echo.
echo Opening browser dashboard...
start http://localhost:3000
echo Starting server...
node server.js
pause
