type Listener = (value: unknown) => unknown;

export class Emitter {
  private listeners: Listener[] = [];
  public event = (listener: Listener) => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((item) => item !== listener);
      },
    };
  };
  public fire(value?: unknown): void {
    this.listeners.forEach((listener) => listener(value));
  }
  public dispose(): void {
    this.listeners = [];
  }
}

export class Cancellation {
  private emitter = new Emitter();
  public token = { isCancellationRequested: false, onCancellationRequested: this.emitter.event };
  public cancel(): void {
    this.token.isCancellationRequested = true;
    this.emitter.fire();
  }
  public dispose(): void {
    this.emitter.dispose();
  }
}
