@echo off
rem dartc-website cho Windows: chạy trực tiếp từ thư mục dự án.
rem Cách dùng: dartc-website.cmd start
node "%~dp0bin\dartc-website" %*
exit /b %ERRORLEVEL%
