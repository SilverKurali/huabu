import {
  AmbientLight,
  BackSide,
  Color,
  DirectionalLight,
  DoubleSide,
  FrontSide,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  ShadowMaterial,
  Vector3,
  type Material,
  type Object3D,
} from 'three'

import type { ShotRenderer } from './render.js'

interface PaintTriangle {
  points: [Vector3, Vector3, Vector3]
  depth: number
  color: Color
  opacity: number
}

interface SceneLights {
  ambient: { color: Color; intensity: number }[]
  directional: { color: Color; intensity: number; direction: Vector3 }[]
}

type ColoredMaterial = Material & {
  color?: Color
  emissive?: Color
  emissiveIntensity?: number
}

const FALLBACK_BACKGROUND = '#202024'

export class SoftwareRenderer implements ShotRenderer {
  private context: CanvasRenderingContext2D | null
  private width: number
  private height: number
  private disposed = false

  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d', { alpha: false }) as CanvasRenderingContext2D | null
    if (!context || typeof context.fill !== 'function' || typeof context.fillRect !== 'function') {
      throw new Error('无法创建 Canvas2D 上下文，CPU 软件渲染不可用')
    }
    this.context = context
    this.width = canvas.width || 300
    this.height = canvas.height || 150
  }

  setSize(width: number, height: number, updateStyle = true): void {
    if (this.disposed) return
    this.width = validDimension(width, this.width)
    this.height = validDimension(height, this.height)
    this.canvas.width = this.width
    this.canvas.height = this.height
    if (updateStyle) {
      this.canvas.style.width = `${this.width}px`
      this.canvas.style.height = `${this.height}px`
    }
  }

  render(scene: unknown, camera: unknown): void {
    if (this.disposed || !this.context) return
    if (!(scene instanceof Scene) || !(camera instanceof PerspectiveCamera)) {
      throw new Error('CPU 软件渲染需要 three Scene 与 PerspectiveCamera')
    }

    scene.updateMatrixWorld(true)
    camera.updateMatrixWorld(true)
    const context = this.context
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.globalAlpha = 1
    context.fillStyle = scene.background instanceof Color
      ? scene.background.getStyle()
      : FALLBACK_BACKGROUND
    context.fillRect(0, 0, this.width, this.height)

    const lights = collectLights(scene)
    const cameraPosition = camera.getWorldPosition(new Vector3())
    const triangles: PaintTriangle[] = []
    scene.traverseVisible((node) => {
      if (!(node instanceof Mesh)) return
      this.collectMeshTriangles(node, camera, cameraPosition, lights, triangles)
    })

    triangles.sort((left, right) => left.depth - right.depth)
    for (const triangle of triangles) {
      const [a, b, c] = triangle.points
      context.globalAlpha = triangle.opacity
      context.fillStyle = triangle.color.getStyle()
      context.beginPath()
      context.moveTo(a.x, a.y)
      context.lineTo(b.x, b.y)
      context.lineTo(c.x, c.y)
      context.closePath()
      context.fill()
    }
    context.globalAlpha = 1
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.context = null
  }

  private collectMeshTriangles(
    mesh: Mesh,
    camera: PerspectiveCamera,
    cameraPosition: Vector3,
    lights: SceneLights,
    output: PaintTriangle[],
  ): void {
    const geometry = mesh.geometry
    const position = geometry.getAttribute('position')
    if (!position || position.itemSize < 3 || position.count < 3) return
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    if (materials.length === 0) return

    const index = geometry.getIndex()
    const vertexCount = index ? index.count : position.count
    const rangeStart = Math.max(0, geometry.drawRange.start)
    const rangeEnd = Math.min(vertexCount, geometry.drawRange.start + geometry.drawRange.count)
    for (let cursor = rangeStart; cursor + 2 < rangeEnd; cursor += 3) {
      const indices: [number, number, number] = [
        index ? index.getX(cursor) : cursor,
        index ? index.getX(cursor + 1) : cursor + 1,
        index ? index.getX(cursor + 2) : cursor + 2,
      ]
      if (indices.some((value) => !Number.isInteger(value) || value < 0 || value >= position.count)) continue
      const material = materialForTriangle(materials, geometry.groups, cursor) as ColoredMaterial
      if (!material || material.visible === false || material instanceof ShadowMaterial) continue

      const world = indices.map((value) =>
        new Vector3().fromBufferAttribute(position, value).applyMatrix4(mesh.matrixWorld),
      ) as [Vector3, Vector3, Vector3]
      if (!world.every(isFiniteVector)) continue
      const edgeA = new Vector3().subVectors(world[1], world[0])
      const edgeB = new Vector3().subVectors(world[2], world[0])
      const normal = new Vector3().crossVectors(edgeA, edgeB)
      if (normal.lengthSq() < 1e-14) continue
      normal.normalize()
      const towardCamera = new Vector3().subVectors(cameraPosition, world[0]).normalize()
      const facing = normal.dot(towardCamera)
      const side = material.side ?? FrontSide
      if (side === FrontSide && facing <= 1e-10) continue
      if (side === BackSide && facing >= -1e-10) continue
      if (side === DoubleSide || side === BackSide) {
        if (facing < 0) normal.negate()
      }

      const view = world.map((point) => point.applyMatrix4(camera.matrixWorldInverse)) as [Vector3, Vector3, Vector3]
      let clipped = clipZ(view, -camera.near, false)
      clipped = clipZ(clipped, -camera.far, true)
      if (clipped.length < 3) continue
      const color = shadeMaterial(material, normal, lights)
      const opacity = material.transparent ? clamp01(material.opacity) : 1
      if (opacity <= 0) continue

      for (let fan = 1; fan + 1 < clipped.length; fan += 1) {
        const triangle = [clipped[0]!, clipped[fan]!, clipped[fan + 1]!] as [Vector3, Vector3, Vector3]
        const projected = triangle.map((point) => project(point, camera, this.width, this.height)) as [
          Vector3,
          Vector3,
          Vector3,
        ]
        if (!projected.every(isFiniteVector) || offscreen(projected, this.width, this.height) || degenerate(projected)) continue
        output.push({
          points: projected,
          depth: (triangle[0].z + triangle[1].z + triangle[2].z) / 3,
          color: color.clone(),
          opacity,
        })
      }
    }
  }
}

function validDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.round(value)) : fallback
}

function materialForTriangle(
  materials: Material[],
  groups: { start: number; count: number; materialIndex?: number }[],
  cursor: number,
): Material | undefined {
  if (materials.length === 1) return materials[0]
  const group = groups.find((item) => cursor >= item.start && cursor < item.start + item.count)
  return materials[group?.materialIndex ?? 0] ?? materials[0]
}

function collectLights(scene: Scene): SceneLights {
  const lights: SceneLights = { ambient: [], directional: [] }
  scene.traverseVisible((node: Object3D) => {
    if (node instanceof AmbientLight) {
      lights.ambient.push({ color: node.color.clone(), intensity: node.intensity })
      return
    }
    if (node instanceof DirectionalLight) {
      const position = node.getWorldPosition(new Vector3())
      const target = node.target.getWorldPosition(new Vector3())
      const direction = position.sub(target)
      if (direction.lengthSq() < 1e-14) return
      lights.directional.push({
        color: node.color.clone(),
        intensity: node.intensity,
        direction: direction.normalize(),
      })
    }
  })
  return lights
}

function shadeMaterial(material: ColoredMaterial, normal: Vector3, lights: SceneLights): Color {
  const base = material.color?.clone() ?? new Color('#ffffff')
  if (material instanceof MeshBasicMaterial) return base
  const energy = new Color(0, 0, 0)
  for (const ambient of lights.ambient) {
    energy.add(ambient.color.clone().multiplyScalar(Math.max(0, ambient.intensity)))
  }
  for (const light of lights.directional) {
    const amount = Math.max(0, normal.dot(light.direction)) * Math.max(0, light.intensity)
    if (amount <= 0) continue
    energy.add(light.color.clone().multiplyScalar(amount))
  }
  base.r = toneMap(base.r * energy.r)
  base.g = toneMap(base.g * energy.g)
  base.b = toneMap(base.b * energy.b)
  if (material.emissive) {
    base.add(material.emissive.clone().multiplyScalar(material.emissiveIntensity ?? 1))
  }
  base.r = clamp01(base.r)
  base.g = clamp01(base.g)
  base.b = clamp01(base.b)
  return base
}

function toneMap(value: number): number {
  const x = Math.max(0, value)
  return clamp01((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14))
}

function clipZ(vertices: Vector3[], plane: number, keepGreater: boolean): Vector3[] {
  const output: Vector3[] = []
  const inside = (point: Vector3) => keepGreater ? point.z >= plane : point.z <= plane
  for (let index = 0; index < vertices.length; index += 1) {
    const current = vertices[index]!
    const next = vertices[(index + 1) % vertices.length]!
    const currentInside = inside(current)
    const nextInside = inside(next)
    if (currentInside) output.push(current.clone())
    if (currentInside === nextInside) continue
    const denominator = next.z - current.z
    if (Math.abs(denominator) < 1e-14) continue
    const amount = (plane - current.z) / denominator
    if (!Number.isFinite(amount)) continue
    output.push(current.clone().lerp(next, amount))
  }
  return output
}

function project(point: Vector3, camera: PerspectiveCamera, width: number, height: number): Vector3 {
  const ndc = point.clone().applyMatrix4(camera.projectionMatrix)
  return new Vector3((ndc.x * 0.5 + 0.5) * width, (-ndc.y * 0.5 + 0.5) * height, ndc.z)
}

function offscreen(points: [Vector3, Vector3, Vector3], width: number, height: number): boolean {
  const xs = points.map((point) => point.x)
  const ys = points.map((point) => point.y)
  return Math.max(...xs) < 0 || Math.min(...xs) > width
    || Math.max(...ys) < 0 || Math.min(...ys) > height
}

function degenerate(points: [Vector3, Vector3, Vector3]): boolean {
  const [a, b, c] = points
  const area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
  return !Number.isFinite(area) || Math.abs(area) < 1e-7
}

function isFiniteVector(point: Vector3): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z)
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0))
}
