@echo off
:: =============================================================================
:: deploy-test.bat - deploy the TEST instance (alongside production).
::
:: Usage:
::   deploy-test.bat <user@server> [--reset-db] [--anonymize] [--bind ip] [--no-build]
::
::   --reset-db  drop the test database and re-clone it from production
::   --anonymize anonymise the existing test database in place, without cloning.
::               Accounts of email.allowedRecipients (config\test.config.jsonc) stay
::
:: Thin wrapper over deploy.bat. The test instance uses the same image, compose
:: file and config mechanics as production; the only difference is the database:
:: when the test database does not exist it is created, cloned from the
:: production one and anonymised before the application starts.
:: =============================================================================

if "%~1"=="" (
    echo.
    echo Usage: deploy-test.bat ^<user@server^> [--reset-db] [--anonymize] [--bind ip] [--no-build]
    echo.
    echo Examples:
    echo   scripts\deploy\deploy-test.bat vvlad1973@192.168.1.200
    echo   scripts\deploy\deploy-test.bat vvlad1973@192.168.1.200 --reset-db
    exit /b 1
)

call "%~dp0deploy.bat" %1 test %2 %3 %4 %5 %6
exit /b %errorlevel%
