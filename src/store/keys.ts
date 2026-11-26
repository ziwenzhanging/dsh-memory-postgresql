/**
 * 与 service 层共用的归一化键：项目目录与实体名。
 * 抽出来是为了存储层建/查唯一索引时与业务层用同一套规则，
 * 避免「业务判重认为不同、数据库唯一索引认为相同」的分裂。
 */

export function normalizeProjectKey(path: string): string {
  return path.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
}

export function normalizeEntityName(name: string): string {
  return name.trim().replace(/\s+/g, ' ')
}

export function entityNameKey(name: string): string {
  return normalizeEntityName(name).toLowerCase()
}
