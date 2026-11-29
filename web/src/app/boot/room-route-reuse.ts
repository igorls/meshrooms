import { Injectable } from '@angular/core';
import { ActivatedRouteSnapshot, DetachedRouteHandle, RouteReuseStrategy } from '@angular/router';

@Injectable()
export class RoomRouteReuse extends RouteReuseStrategy {
  override shouldDetach(): boolean {
    return false;
  }

  override store(): void {
    // Route detachment is disabled; RoomPage is recreated per room id.
  }

  override shouldAttach(): boolean {
    return false;
  }

  override retrieve(): DetachedRouteHandle | null {
    return null;
  }

  override shouldReuseRoute(future: ActivatedRouteSnapshot, curr: ActivatedRouteSnapshot): boolean {
    if (future.routeConfig !== curr.routeConfig) return false;
    if ('id' in future.params || 'id' in curr.params) {
      return future.params['id'] === curr.params['id'];
    }
    return true;
  }
}
