/** The mission kit refused a request from the mission itself (bad input or an unsupported action). The run says
 * nothing about the network, so it is recorded as blocked, never as a failed check or a finding. */
export class MissionRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = 'MissionRefusal';
  }
}
