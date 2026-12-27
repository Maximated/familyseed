import type { FastifyInstance } from "fastify";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { HttpError } from "../http-error.js";
import { logChange } from "../tree-context.js";
import { deriveLineagesFromSurnames } from "./individuals.js";
import { accentFreeKey, lineageIdentityKey, splitLineageName, withinOneEdit } from "../lineage-names.js";

// Catches lineages that already split apart *before* deriveLineagesFromSurnames
// started grouping by lineageMatchKey — e.g. "Jasiurkowski" and "Jasiurkowska"
// both already existing as their own lineage from before that fix, or the
// same name spelled with another case/dash/Unicode form. Groups every
// lineage in the tree by lineageIdentityKey and, for any group with more
// than one, folds the rest into whichever already has the most members (a
// tie-break by earliest createdAt, so the outcome is deterministic rather
// than depending on query order) — moving each membership over first since
// a person could in principle already belong to both, then deleting the
// merged-away lineage (its own now-empty membership rows cascade with it).
// Returns how many lineages were removed this way, purely for the response
// message; the caller already re-fetches the surviving set itself.
async function mergeGenderedLineageDuplicates(tx: Prisma.TransactionClient, treeId: string): Promise<number> {
  const lineages = await tx.lineage.findMany({
    where: { treeId },
    include: { _count: { select: { individuals: true } } },
  });

  const groups = new Map<string, typeof lineages>();
  for (const lineage of lineages) {
    // Identity, not match key: "García (Toledo)" was split off from
    // "García" on purpose and must not be folded back in here.
    const key = lineageIdentityKey(lineage.name);
    const group = groups.get(key);
    if (group) group.push(lineage);
    else groups.set(key, [lineage]);
  }

  let mergedCount = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [survivor, ...rest] = [...group].sort((a, b) => {
      if (b._count.individuals !== a._count.individuals) return b._count.individuals - a._count.individuals;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    for (const loser of rest) {
      const memberships = await tx.individualLineage.findMany({ where: { lineageId: loser.id } });
      for (const membership of memberships) {
        await tx.individualLineage.upsert({
          where: { individualId_lineageId: { individualId: membership.individualId, lineageId: survivor.id } },
          create: { individualId: membership.individualId, lineageId: survivor.id },
          update: {},
        });
      }
      await tx.lineage.delete({ where: { id: loser.id } });
      mergedCount += 1;
    }
  }

  return mergedCount;
}

// Blood kinship as the tree records it, for telling apart two families
// that happen to share a surname: parent↔child and siblings (children of
// the same union). Partners are deliberately not an edge — marrying into a
// family doesn't make two lineages one.
type KinGraph = Map<string, Set<string>>;

async function loadKinGraph(treeId: string): Promise<KinGraph> {
  const families = await prisma.family.findMany({
    where: { treeId },
    select: { partner1Id: true, partner2Id: true, children: { select: { individualId: true } } },
  });
  const graph: KinGraph = new Map();
  const link = (a: string, b: string) => {
    if (a === b) return;
    (graph.get(a) ?? graph.set(a, new Set()).get(a)!).add(b);
    (graph.get(b) ?? graph.set(b, new Set()).get(b)!).add(a);
  };
  for (const family of families) {
    const parents = [family.partner1Id, family.partner2Id].filter((id): id is string => !!id);
    const children = family.children.map((c) => c.individualId);
    for (const child of children) {
      for (const parent of parents) link(parent, child);
      for (const sibling of children) link(child, sibling);
    }
  }
  return graph;
}

// Groups of `members` connected by kinship *through other members only* —
// two García branches joined by a López grandmother aren't the same
// lineage. Largest group first.
function kinGroups(members: string[], graph: KinGraph): string[][] {
  const inSet = new Set(members);
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const start of members) {
    if (seen.has(start)) continue;
    const group: string[] = [];
    const stack = [start];
    seen.add(start);
    while (stack.length) {
      const id = stack.pop()!;
      group.push(id);
      for (const next of graph.get(id) ?? []) {
        if (inSet.has(next) && !seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    groups.push(group);
  }
  return groups.sort((a, b) => b.length - a.length);
}

type ReviewPerson = { id: string; label: string };

type DuplicateSuggestion = {
  // "same": spelled the same once case/dashes/Unicode are ignored;
  // "accents": only accents differ; "spelling": one letter apart.
  reason: "same" | "accents" | "spelling";
  // Whether any member of one is parent, child or sibling of a member of
  // another — the strongest hint they really are one family.
  related: boolean;
  lineages: Array<{ id: string; name: string; memberCount: number; sample: ReviewPerson[] }>;
};

type SplitSuggestion = {
  lineage: { id: string; name: string; memberCount: number };
  groups: Array<{ size: number; memberIds: string[]; sample: ReviewPerson[] }>;
  // Members with no kin inside the lineage at all — usually someone whose
  // parents simply aren't in the tree, too common to list as a "family".
  loose: number;
};

const REASON_RANK = { same: 0, accents: 1, spelling: 2 } as const;
const SAMPLE_SIZE = 4;

const createLineageBodySchema = {
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string", minLength: 1 },
    color: { type: "string" },
  },
  additionalProperties: false,
};

type CreateLineageBody = {
  name: string;
  color?: string;
};

const updateLineageBodySchema = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1 },
    color: { type: "string" },
  },
  additionalProperties: false,
};

type UpdateLineageBody = {
  name?: string;
  color?: string;
};

export default async function lineageRoutes(fastify: FastifyInstance) {
  fastify.get("/", async (request) => {
    const treeId = request.treeId!;
    const lineages = await prisma.lineage.findMany({
      where: { treeId },
      orderBy: { name: "asc" },
      select: { id: true, name: true, color: true, _count: { select: { individuals: true } } },
    });
    return lineages.map(({ _count, ...lineage }) => ({ ...lineage, memberCount: _count.individuals }));
  });

  fastify.post("/", { schema: { body: createLineageBodySchema } }, async (request, reply) => {
    const treeId = request.treeId!;
    const { name, color } = request.body as CreateLineageBody;

    // The same lineage spelled again (another case, another "á") is that
    // lineage, not a second one — /derive would only merge them later.
    const key = lineageIdentityKey(name);
    const existing = (await prisma.lineage.findMany({ where: { treeId } })).find((l) => lineageIdentityKey(l.name) === key);
    if (existing) return reply.code(200).send(existing);

    const lineage = await prisma.lineage.create({ data: { treeId, name: name.trim(), color } });
    await logChange({
      treeId,
      userId: request.userId ?? null,
      action: "lineage.create",
      entityType: "Lineage",
      entityId: lineage.id,
      summary: lineage.name,
    });

    return reply.code(201).send(lineage);
  });

  fastify.patch("/:id", { schema: { body: updateLineageBodySchema } }, async (request, reply) => {
    const treeId = request.treeId!;
    const { id } = request.params as { id: string };
    const updates = request.body as UpdateLineageBody;

    try {
      const existing = await prisma.lineage.findFirst({ where: { id, treeId } });
      if (!existing) throw new HttpError(404, `No existe la rama ${id}`);

      // Renaming onto another lineage's name (fixing "Gil-Sanchez" into the
      // "Gil-Sánchez" that already exists) would leave two lineages /derive
      // later merges silently — answer with the clash so the UI can offer
      // the merge itself. Keeping both means telling them apart by name
      // ("García (Toledo)"), which is what keeps them apart for good.
      if (updates.name !== undefined) {
        const key = lineageIdentityKey(updates.name);
        const clash = await prisma.lineage.findMany({
          where: { treeId, id: { not: id } },
          include: { _count: { select: { individuals: true } } },
        });
        const conflict = clash.find((l) => lineageIdentityKey(l.name) === key);
        if (conflict) {
          return reply.code(409).send({
            error: `Ya existe el linaje «${conflict.name}»`,
            code: "LINEAGE_NAME_TAKEN",
            conflict: { id: conflict.id, name: conflict.name, memberCount: conflict._count.individuals },
          });
        }
      }

      const lineage = await prisma.lineage.update({
        where: { id },
        data: { name: updates.name?.trim(), color: updates.color },
      });
      await logChange({
        treeId,
        userId: request.userId ?? null,
        action: "lineage.update",
        entityType: "Lineage",
        entityId: lineage.id,
        summary: lineage.name,
      });

      return reply.send(lineage);
    } catch (error) {
      if (error instanceof HttpError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      request.log.error(error);
      return reply.code(500).send({ error: "Error interno" });
    }
  });

  fastify.delete("/:id", async (request, reply) => {
    const treeId = request.treeId!;
    const { id } = request.params as { id: string };

    try {
      const existing = await prisma.lineage.findFirst({ where: { id, treeId } });
      if (!existing) throw new HttpError(404, `No existe la rama ${id}`);

      await prisma.lineage.delete({ where: { id } });
      await logChange({
        treeId,
        userId: request.userId ?? null,
        action: "lineage.delete",
        entityType: "Lineage",
        entityId: id,
        summary: existing.name,
      });

      return reply.code(204).send();
    } catch (error) {
      if (error instanceof HttpError) {
        return reply.code(error.statusCode).send({ error: error.message });
      }
      request.log.error(error);
      return reply.code(500).send({ error: "Error interno" });
    }
  });

  // Worklist for the lineage review: likely duplicates (one family spelled
  // two ways) and lineages that look like several unrelated families under
  // one surname. Read-only — every change goes through /merge or /split.
  fastify.get("/review", async (request) => {
    const treeId = request.treeId!;
    const [lineages, memberships, individuals, graph] = await Promise.all([
      prisma.lineage.findMany({ where: { treeId }, select: { id: true, name: true } }),
      prisma.individualLineage.findMany({
        where: { lineage: { treeId }, individual: { deletedAt: null } },
        select: { lineageId: true, individualId: true },
      }),
      prisma.individual.findMany({
        where: { treeId, deletedAt: null },
        select: { id: true, givenNames: true, surname1: true, surname2: true, birthDateValue: true, birthDateText: true },
      }),
      loadKinGraph(treeId),
    ]);

    const people = new Map(individuals.map((ind) => [ind.id, ind]));
    const membersOf = new Map<string, string[]>(lineages.map((l) => [l.id, []]));
    for (const m of memberships) membersOf.get(m.lineageId)?.push(m.individualId);

    // Eldest first — the oldest known member is what a family is usually
    // recognised by ("the García of great-grandfather Ramón").
    const byAge = (ids: string[]) =>
      [...ids].sort((a, b) => {
        const da = people.get(a)?.birthDateValue?.getTime() ?? Infinity;
        const db = people.get(b)?.birthDateValue?.getTime() ?? Infinity;
        return da - db;
      });
    const sample = (ids: string[]): ReviewPerson[] =>
      byAge(ids)
        .slice(0, SAMPLE_SIZE)
        .map((id) => {
          const p = people.get(id)!;
          const name = [p.givenNames, p.surname1, p.surname2].filter(Boolean).join(" ");
          return { id, label: p.birthDateText ? `${name} (${p.birthDateText})` : name };
        });

    // Duplicates: pairs by the strictest reason that applies, merged into
    // groups so "Gil-Sanchez", "Gil-Sánchez" and "gil-sánchez" come as one.
    const parent = new Map(lineages.map((l) => [l.id, l.id]));
    const find = (id: string): string => {
      while (parent.get(id) !== id) id = parent.get(id)!;
      return id;
    };
    const groupReason = new Map<string, DuplicateSuggestion["reason"]>();
    const keyed = lineages.map((l) => ({
      ...l,
      identity: lineageIdentityKey(l.name),
      accentFree: accentFreeKey(l.name),
      qualifier: splitLineageName(l.name).qualifier,
    }));
    for (let i = 0; i < keyed.length; i++) {
      for (let j = i + 1; j < keyed.length; j++) {
        const a = keyed[i];
        const b = keyed[j];
        let reason: DuplicateSuggestion["reason"] | null = null;
        if (a.identity === b.identity) reason = "same";
        else if (a.accentFree === b.accentFree) reason = "accents";
        // Short names are one letter from too many others ("Gil"/"Gill"
        // may well be two families), and a qualifier is a deliberate split.
        else if (a.qualifier === b.qualifier && Math.min(a.accentFree.length, b.accentFree.length) >= 7 && withinOneEdit(a.accentFree, b.accentFree)) {
          reason = "spelling";
        }
        if (!reason) continue;
        const ra = find(a.id);
        const rb = find(b.id);
        const merged = [groupReason.get(ra), groupReason.get(rb), reason]
          .filter((r): r is DuplicateSuggestion["reason"] => !!r)
          .reduce((worst, r) => (REASON_RANK[r] > REASON_RANK[worst] ? r : worst));
        if (ra !== rb) parent.set(rb, ra);
        groupReason.set(ra, merged);
      }
    }
    const duplicateGroups = new Map<string, string[]>();
    for (const l of lineages) {
      const root = find(l.id);
      if (!groupReason.has(root)) continue;
      (duplicateGroups.get(root) ?? duplicateGroups.set(root, []).get(root)!).push(l.id);
    }
    const lineageById = new Map(lineages.map((l) => [l.id, l]));
    const duplicates: DuplicateSuggestion[] = [...duplicateGroups.entries()]
      .filter(([, ids]) => ids.length > 1)
      .map(([root, ids]) => {
        const all = [...new Set(ids.flatMap((id) => membersOf.get(id)!))];
        const groupOf = new Map<string, number>();
        kinGroups(all, graph).forEach((g, i) => g.forEach((member) => groupOf.set(member, i)));
        const groupsPerLineage = ids.map((id) => new Set(membersOf.get(id)!.map((m) => groupOf.get(m))));
        const related = groupsPerLineage.some((mine, i) =>
          groupsPerLineage.some((theirs, j) => j !== i && [...mine].some((g) => theirs.has(g))),
        );
        return {
          reason: groupReason.get(root)!,
          related,
          lineages: ids
            .map((id) => ({
              id,
              name: lineageById.get(id)!.name,
              memberCount: membersOf.get(id)!.length,
              sample: sample(membersOf.get(id)!),
            }))
            .sort((a, b) => b.memberCount - a.memberCount),
        };
      })
      .sort((a, b) => REASON_RANK[a.reason] - REASON_RANK[b.reason]);

    // Splits: a lineage with two or more kin groups of 2+ people.
    const splits: SplitSuggestion[] = [];
    for (const l of lineages) {
      const members = membersOf.get(l.id)!;
      if (members.length < 4) continue;
      const groups = kinGroups(members, graph);
      const families = groups.filter((g) => g.length >= 2);
      if (families.length < 2) continue;
      splits.push({
        lineage: { id: l.id, name: l.name, memberCount: members.length },
        groups: families.map((g) => ({ size: g.length, memberIds: g, sample: sample(g) })),
        loose: groups.length - families.length,
      });
    }
    splits.sort((a, b) => b.lineage.memberCount - a.lineage.memberCount);

    return { duplicates, splits };
  });

  // Folds `sourceIds` into `targetId`: every membership moves over (a
  // person already in both just stays in the target), the sources are
  // deleted, and the target optionally takes a new name — usually the
  // correctly spelled one the user picked.
  fastify.post(
    "/merge",
    {
      schema: {
        body: {
          type: "object",
          required: ["targetId", "sourceIds"],
          properties: {
            targetId: { type: "string", minLength: 1 },
            sourceIds: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
            name: { type: "string", minLength: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const treeId = request.treeId!;
      const { targetId, sourceIds, name } = request.body as { targetId: string; sourceIds: string[]; name?: string };
      const sources = [...new Set(sourceIds)].filter((id) => id !== targetId);
      if (sources.length === 0) return reply.code(400).send({ error: "No hay linajes que fusionar" });

      const found = await prisma.lineage.findMany({ where: { treeId, id: { in: [targetId, ...sources] } } });
      if (found.length !== sources.length + 1) return reply.code(404).send({ error: "Algún linaje ya no existe" });

      const target = await prisma.$transaction(async (tx) => {
        const moving = await tx.individualLineage.findMany({
          where: { lineageId: { in: sources } },
          select: { individualId: true },
        });
        await tx.individualLineage.createMany({
          data: [...new Set(moving.map((m) => m.individualId))].map((individualId) => ({ individualId, lineageId: targetId })),
          skipDuplicates: true,
        });
        await tx.lineage.deleteMany({ where: { id: { in: sources } } });
        return tx.lineage.update({ where: { id: targetId }, data: name ? { name: name.trim() } : {} });
      });

      await logChange({
        treeId,
        userId: request.userId ?? null,
        action: "lineage.merge",
        entityType: "Lineage",
        entityId: targetId,
        summary: `${found.filter((l) => l.id !== targetId).map((l) => l.name).join(", ")} → ${target.name}`,
      });
      return reply.send(target);
    },
  );

  // Moves the given members out of a lineage into a new one — for two
  // unrelated families under one surname. The new name has to differ from
  // every existing lineage ("García (Toledo)"), or auto-derivation and
  // /derive would have no way to keep them apart.
  fastify.post(
    "/:id/split",
    {
      schema: {
        body: {
          type: "object",
          required: ["individualIds", "name"],
          properties: {
            individualIds: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
            name: { type: "string", minLength: 1 },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const treeId = request.treeId!;
      const { id } = request.params as { id: string };
      const { individualIds, name } = request.body as { individualIds: string[]; name: string };

      const source = await prisma.lineage.findFirst({ where: { id, treeId } });
      if (!source) return reply.code(404).send({ error: `No existe la rama ${id}` });

      const key = lineageIdentityKey(name);
      const all = await prisma.lineage.findMany({ where: { treeId } });
      const conflict = all.find((l) => lineageIdentityKey(l.name) === key);
      if (conflict) {
        return reply.code(409).send({ error: `Ya existe el linaje «${conflict.name}»: elige otro nombre`, code: "LINEAGE_NAME_TAKEN" });
      }

      try {
        const created = await prisma.$transaction(async (tx) => {
          const lineage = await tx.lineage.create({ data: { treeId, name: name.trim(), color: source.color } });
          const moved = await tx.individualLineage.updateMany({
            where: { lineageId: id, individualId: { in: individualIds } },
            data: { lineageId: lineage.id },
          });
          if (moved.count === 0) throw new HttpError(400, "Ninguna de esas personas está en este linaje");
          return lineage;
        });

        await logChange({
          treeId,
          userId: request.userId ?? null,
          action: "lineage.split",
          entityType: "Lineage",
          entityId: created.id,
          summary: `${source.name} → ${created.name} (${individualIds.length})`,
        });
        return reply.code(201).send(created);
      } catch (error) {
        if (error instanceof HttpError) return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
    },
  );

  // Manual fallback for the auto-derivation every create/edit/import
  // already does on its own — covers data that predates that feature, or
  // slipped through some path that doesn't call it (an older import, a
  // direct DB write, etc). Re-running it is always safe: it only ever
  // creates a lineage the first time a given name is seen and upserts the
  // membership, never removes anything a user unchecked on purpose (the
  // one exception being mergeGenderedLineageDuplicates below, which only
  // ever removes a lineage by folding its members into another one that
  // stands in for the exact same family).
  fastify.post("/derive", async (request, reply) => {
    const treeId = request.treeId!;

    const individuals = await prisma.individual.findMany({
      where: { treeId, deletedAt: null },
      select: { id: true, surname1: true, surname1BirthName: true },
    });

    const mergedCount = await prisma.$transaction(
      async (tx) => {
        for (const ind of individuals) {
          await deriveLineagesFromSurnames(tx, treeId, ind.id, [ind.surname1, ind.surname1BirthName]);
        }
        return mergeGenderedLineageDuplicates(tx, treeId);
      },
      { timeout: 30_000 },
    );

    const lineages = await prisma.lineage.findMany({ where: { treeId }, orderBy: { name: "asc" } });

    await logChange({
      treeId,
      userId: request.userId ?? null,
      action: "lineage.derive",
      entityType: "Tree",
      entityId: treeId,
      summary: `${individuals.length} personas revisadas, ${mergedCount} ramas fusionadas`,
    });

    return reply.send({ lineages, mergedCount });
  });
}
