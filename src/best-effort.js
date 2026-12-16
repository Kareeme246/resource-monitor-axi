export function bestEffort(action) {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}
