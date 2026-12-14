const splashLogo = document.getElementById('splash-logo');
const DEFAULT_SPLASH_LOGO = splashLogo.getAttribute('src');

// Shows the player's highest Steam medal in place of the logo
function applySplashMedal(medal) {
    if (medal && medal.dataUri) {
        splashLogo.src = medal.dataUri;
        splashLogo.alt = medal.name || 'Medal';
    } else {
        splashLogo.src = DEFAULT_SPLASH_LOGO;
        splashLogo.alt = 'HEATLabs Logo';
    }
}

window.splashAPI.getMedal()
    .then(applySplashMedal)
    .catch(error => console.warn('Could not load splash medal:', error));

// The live lookup finished after the splash picked a logo and the result was different
window.splashAPI.onMedalUpdated(applySplashMedal);
