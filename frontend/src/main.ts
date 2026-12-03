import { ApiError, createOrder, listOrders, setFailureReporter, triggerDebug, type DebugScenario, type Order } from './api';
import { initTelemetry, reportApiFailure } from './telemetry';

// First, so errors thrown while the page starts are captured too.
initTelemetry();
setFailureReporter((error) => reportApiFailure(error));

const form = document.querySelector<HTMLFormElement>('#order-form')!;
const list = document.querySelector<HTMLUListElement>('#orders')!;
const status = document.querySelector<HTMLParagraphElement>('#status')!;

function showError(error: unknown): void {
  if (error instanceof ApiError) {
    status.textContent = `${error.message} — request ${error.requestId}`;
  } else {
    status.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderOrders(orders: Order[]): void {
  list.replaceChildren(
    ...orders.map((order) => {
      const li = document.createElement('li');
      li.textContent = `#${order.id} — ${order.item} × ${order.quantity}`;
      return li;
    }),
  );
}

async function refresh(): Promise<void> {
  try {
    renderOrders(await listOrders());
    status.textContent = '';
  } catch (error) {
    showError(error);
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const data = new FormData(form);
  try {
    await createOrder(String(data.get('item')), Number(data.get('quantity')));
    form.reset();
    await refresh();
  } catch (error) {
    showError(error);
  }
});

// P2-07 demo controls
document.querySelector('#throw-frontend-error')!.addEventListener('click', () => {
  throw new Error('Deliberate frontend error from the "Throw frontend error" button');
});

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-scenario]')) {
  button.addEventListener('click', async () => {
    status.textContent = `Running ${button.dataset.scenario}…`;
    try {
      await triggerDebug(button.dataset.scenario as DebugScenario);
      status.textContent = 'No error (are debug routes enabled?)';
    } catch (error) {
      showError(error);
    }
  });
}

void refresh();
