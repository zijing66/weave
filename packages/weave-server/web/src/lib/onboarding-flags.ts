/** 首启引导的 localStorage 显隐旗标（原 OnboardingCard 导出；三步卡退役后独立成件）。 */

const ONBOARDING_PROJECT_KEY = 'weave:onboarding-project';
const ONBOARDING_DISMISSED_KEY = 'weave:onboarding-dismissed';

export function onboardingStarted(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_PROJECT_KEY) !== null;
  } catch {
    return false;
  }
}

export function onboardingDismissed(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}
