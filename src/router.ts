/**
 * Channel selection: priority groups plus smooth weighted round-robin.
 *
 * For each model, enabled channels are grouped by `priority` ascending. Inside
 * one priority group the first candidate is chosen with nginx-style smooth
 * weighted round-robin (SWRR); the remaining channels are ordered by weight
 * descending while preserving configuration order for ties. Every call to
 * `Router.candidates` advances each group's SWRR state by exactly one step.
 *
 * Routing state is keyed by model. JavaScript's synchronous execution model
 * makes one `candidates` call atomic (no awaits inside), so state updates
 * cannot interleave. The returned list is a snapshot: the list and every
 * channel in it are fresh deep copies.
 */
import type { AppConfig, ChannelConfig } from "./config.js";
import { ModelNotFoundError, NoChannelAvailableError } from "./errors.js";

function cloneChannel(channel: ChannelConfig): ChannelConfig {
  return structuredClone(channel);
}

class WeightedGroup {
  private readonly channels: ChannelConfig[];
  private readonly weights: number[];
  private readonly totalWeight: number;
  private readonly currentWeights: number[];
  private readonly weightOrder: number[];

  constructor(channels: ChannelConfig[]) {
    // The router owns this snapshot so later changes to the config cannot
    // affect routing decisions.
    this.channels = channels.map(cloneChannel);
    this.weights = this.channels.map((channel) => channel.weight);
    this.totalWeight = this.weights.reduce((sum, weight) => sum + weight, 0);
    this.currentWeights = new Array<number>(this.channels.length).fill(0);
    // Descending weight; equal weights keep configuration order.
    this.weightOrder = this.channels
      .map((_channel, index) => index)
      .sort((left, right) => this.weights[right] - this.weights[left] || left - right);
  }

  /** Advance SWRR one step and return this group's ordered channel snapshot. */
  nextChannels(): ChannelConfig[] {
    for (let index = 0; index < this.weights.length; index += 1) {
      this.currentWeights[index] += this.weights[index];
    }

    let selected = 0;
    for (let index = 1; index < this.weights.length; index += 1) {
      // Strict comparison keeps configuration order as the tie-breaker.
      if (this.currentWeights[index] > this.currentWeights[selected]) {
        selected = index;
      }
    }
    this.currentWeights[selected] -= this.totalWeight;

    const order = [selected, ...this.weightOrder.filter((index) => index !== selected)];
    return order.map((index) => cloneChannel(this.channels[index]));
  }
}

export class Router {
  private readonly models = new Map<string, WeightedGroup[]>();

  constructor(config: AppConfig) {
    for (const model of config.models) {
      const byPriority = new Map<number, ChannelConfig[]>();
      for (const channel of model.channels) {
        if (!channel.enabled) continue;
        const group = byPriority.get(channel.priority);
        if (group === undefined) byPriority.set(channel.priority, [channel]);
        else group.push(channel);
      }

      const priorities = [...byPriority.keys()].sort((left, right) => left - right);
      const groups = priorities.map((priority) => new WeightedGroup(byPriority.get(priority) ?? []));
      this.models.set(model.name, groups);
    }
  }

  /** Return the enabled channels for `model` in the order to try them. */
  candidates(model: string): ChannelConfig[] {
    const groups = this.models.get(model);
    if (groups === undefined) {
      throw new ModelNotFoundError(model);
    }
    if (groups.length === 0) {
      throw new NoChannelAvailableError(model);
    }

    const ordered: ChannelConfig[] = [];
    for (const group of groups) {
      ordered.push(...group.nextChannels());
    }
    return ordered;
  }
}
